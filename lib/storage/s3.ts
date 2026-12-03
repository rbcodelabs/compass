import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3"
import { s3Config } from "@/lib/storage/config"
import { s3CredentialsProvider } from "@/lib/storage/s3-credentials"
import { isNotFound, redactS3Error, S3StorageError, withS3Errors } from "@/lib/storage/s3-errors"

/**
 * Amazon S3 as an optional second implementation of Compass's private storage seam (`ArtifactStorage`).
 *
 * One private bucket, a prefix per store. Objects carry no ACL and nothing is made public: access is the role's policy.
 * Credentials come from `s3-credentials.ts`; no key is read here. Encryption is left to the bucket default.
 *
 * Nothing in the app calls this yet. It becomes reachable only through later wiring, and only when
 * `COMPASS_STORAGE_BACKEND=s3`.
 *
 * Differences from the Blob store, on purpose:
 * - A 403 is **not** folded into "not found". With list permission on the store prefix, S3 answers a missing key with 404,
 *   so a 403 means the role is mis-scoped and surfaces as an `access-denied` error naming the missing permission.
 * - There is no delete. `del` always throws `deletion-disabled` and sends nothing. Deletion needs the ownership and
 *   reference guards that live in `lib/feedback-attachment-ownership.ts` and arrives in a separate change.
 * - Every provider error is redacted (`s3-errors.ts`): no bucket, key or request id reaches a log or a response.
 */

export type S3Store = "artifacts" | "capability-packs" | "research" | "agent-sessions" | "public"

/** The store a journal logical store name lives in. */
export const IMPORT_ASSET_S3_STORE = { artifact: "artifacts", research: "research", feedback: "public" } as const

/**
 * Maps a logical storage pathname to its S3 key: `<store>/` plus the pathname, with its own leading `<store>/` segment
 * removed when it has one (Blob pathnames for artifacts already begin with `artifacts/`). Rejects anything that could
 * address a different prefix: absolute paths, `.`/`..` segments, empty segments, backslashes and control characters. The
 * check runs on the pathname before the prefix is added, so `..` can never reach another store.
 */
export function s3ObjectKey(store: S3Store, pathname: string): string {
  if (typeof pathname !== "string" || pathname.length === 0 || pathname.length > 900) throw new Error("Invalid storage path")
  if (/[\u0000-\u001f\u007f\\]/.test(pathname) || pathname.startsWith("/")) throw new Error("Invalid storage path")
  for (const segment of pathname.split("/")) {
    if (segment === "" || segment === "." || segment === "..") throw new Error("Invalid storage path")
  }
  const prefix = `${store}/`
  return `${prefix}${pathname.startsWith(prefix) ? pathname.slice(prefix.length) : pathname}`
}

let cached: { signature: string; client: S3Client } | undefined

/** The shared client and bucket. Throws a configuration error (not redacted: it names only environment variables). */
export function getS3Client(): { client: S3Client; bucket: string } {
  const config = s3Config()
  const credentials = s3CredentialsProvider(process.env, config.region)
  const signature = JSON.stringify([
    config.region, config.forcePathStyle, process.env.AWS_ENDPOINT_URL_S3, process.env.AWS_ENDPOINT_URL,
    process.env.AWS_ROLE_ARN, Boolean(process.env.VERCEL),
  ])
  if (!cached || cached.signature !== signature) {
    cached = {
      signature,
      client: new S3Client({
        ...(config.region ? { region: config.region } : {}),
        ...(config.forcePathStyle ? { forcePathStyle: true } : {}),
        ...(credentials ? { credentials } : {}),
        // Create-only writes must not depend on an opportunistic checksum header.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      }),
    }
  }
  return { client: cached.client, bucket: config.bucket }
}

/** Identity of the provider and namespace a stored object lives in, recorded by the import journal. */
export function s3ProviderIdentity(store: keyof typeof IMPORT_ASSET_S3_STORE): { provider: "s3"; namespace: string } {
  const { bucket } = s3Config()
  return { provider: "s3", namespace: `${bucket}/${IMPORT_ASSET_S3_STORE[store]}/` }
}

export const PRIVATE_CACHE_CONTROL = "private, no-store"
/** Stored on every object so a stray direct GET downloads rather than renders. */
export const SAFE_CONTENT_DISPOSITION = "attachment"

/** Create-only write. Returns false when the key already exists; retries a concurrent-write conflict a few times. */
export async function putObjectIfAbsent(client: S3Client, input: PutObjectCommandInput): Promise<boolean> {
  const attempts = 3
  for (let attempt = 1; ; attempt++) {
    try {
      await client.send(new PutObjectCommand({ ...input, IfNoneMatch: "*" }))
      return true
    } catch (error) {
      const redacted = redactS3Error("put", error)
      if (redacted.code === "precondition-failed") return false
      const name = (error as { name?: string } | null)?.name
      if (name !== "ConditionalRequestConflict" || attempt >= attempts) throw redacted
    }
  }
}

export type S3PrivateStorage = {
  put(pathname: string, bytes: Uint8Array, contentType?: string, options?: { overwrite?: boolean }): Promise<{ pathname: string; created?: boolean }>
  get(pathname: string): Promise<Uint8Array | null>
  /** Streaming read; the object is never buffered here. Null when it does not exist. */
  getStream(pathname: string): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null } | null>
  /** Always throws `deletion-disabled`; see the file header. */
  del(pathname: string): Promise<void>
}

/** Private object store for one prefix. Same contract as the Blob and disk stores, minus delete. */
export function createS3Storage(store: Exclude<S3Store, "public">): S3PrivateStorage {
  return {
    async put(pathname, bytes, contentType = "text/html; charset=utf-8", options) {
      const key = s3ObjectKey(store, pathname)
      const { client, bucket } = getS3Client()
      const input = {
        Bucket: bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        CacheControl: PRIVATE_CACHE_CONTROL,
        ContentDisposition: SAFE_CONTENT_DISPOSITION,
      }
      if (options?.overwrite === false) return { pathname, created: await putObjectIfAbsent(client, input) }
      await withS3Errors("put", () => client.send(new PutObjectCommand(input)))
      return { pathname }
    },
    async get(pathname) {
      const key = s3ObjectKey(store, pathname)
      const { client, bucket } = getS3Client()
      return withS3Errors("get", async () => {
        try {
          const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
          return result.Body ? await result.Body.transformToByteArray() : null
        } catch (error) {
          if (isNotFound(error)) return null
          throw error
        }
      })
    },
    async getStream(pathname) {
      const key = s3ObjectKey(store, pathname)
      const { client, bucket } = getS3Client()
      return withS3Errors("get", async () => {
        try {
          const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
          if (!result.Body) return null
          return {
            stream: result.Body.transformToWebStream() as ReadableStream<Uint8Array>,
            size: typeof result.ContentLength === "number" ? result.ContentLength : null,
          }
        } catch (error) {
          if (isNotFound(error)) return null
          throw error
        }
      })
    },
    async del() {
      throw new S3StorageError("delete", "deletion-disabled")
    },
  }
}
