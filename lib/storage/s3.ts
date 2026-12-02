import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type GetObjectCommandOutput,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import type { PresignedUploadTarget } from "@/lib/storage/direct-upload-client"
import { s3Config } from "@/lib/storage/config"
import { insideGuardedRelease } from "@/lib/storage/delete-guard"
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
 *   reference guards that live in `lib/feedback-attachment-ownership.ts` and arrives in a separate change. Because of that,
 *   direct-upload staging objects are never removed by the app: they live under `tmp/` so a bucket lifecycle rule on that
 *   prefix (see docs) expires them, and a staged upload is made single-use by a create-only claim marker instead.
 * - Every provider error is redacted (`s3-errors.ts`): no bucket, key or request id reaches a log or a response.
 */

export type S3Store = "artifacts" | "capability-packs" | "research" | "agent-sessions" | "public"

/** Pathname prefixes of unconsumed direct-upload staging objects. They are stored under `tmp/` so a lifecycle rule can expire them. */
const STAGING_PREFIXES = ["artifact-staging/", "workspace-import-staging/"]

/** The store a journal logical store name lives in. */
export const IMPORT_ASSET_S3_STORE = { artifact: "artifacts", research: "research", feedback: "public" } as const

/**
 * Maps a logical storage pathname to its S3 key: `<store>/` plus the pathname, with its own leading `<store>/` segment
 * removed when it has one (Blob pathnames for artifacts already begin with `artifacts/`). Rejects anything that could
 * address a different prefix: absolute paths, `.`/`..` segments, empty segments, backslashes and control characters. The
 * check runs on the pathname before the prefix is added, so `..` can never reach another store. Direct-upload staging
 * pathnames map to `tmp/<pathname>` instead, so one lifecycle rule on `tmp/` expires abandoned and consumed uploads.
 */
export function s3ObjectKey(store: S3Store, pathname: string): string {
  if (typeof pathname !== "string" || pathname.length === 0 || pathname.length > 900) throw new Error("Invalid storage path")
  if (/[\u0000-\u001f\u007f\\]/.test(pathname) || pathname.startsWith("/")) throw new Error("Invalid storage path")
  for (const segment of pathname.split("/")) {
    if (segment === "" || segment === "." || segment === "..") throw new Error("Invalid storage path")
  }
  if (store === "artifacts" && STAGING_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return `tmp/${pathname}`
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
/** Public objects can stop existing while their URLs are still known (a later change adds deletion), so nothing is cached on the object. */
export const PUBLIC_CACHE_CONTROL = "no-store"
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
  /**
   * Make a staged direct upload single-use: a create-only claim marker next to the staging object. Throws when the upload was
   * already claimed. There is no release: the app cannot delete, so a claimed receipt stays used and the caller prepares a new
   * upload (the unused staging object and the marker expire with the `tmp/` lifecycle rule).
   */
  claimStagedUpload(pathname: string): Promise<() => Promise<void>>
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
    async claimStagedUpload(pathname) {
      const stagingKey = s3ObjectKey(store, pathname)
      if (!stagingKey.startsWith("tmp/")) throw new Error("Invalid upload staging path")
      const { client, bucket } = getS3Client()
      const created = await putObjectIfAbsent(client, {
        Bucket: bucket, Key: `${stagingKey}.claim`, Body: new Uint8Array(), CacheControl: PRIVATE_CACHE_CONTROL,
      })
      if (!created) throw new Error("This upload receipt is already used or is being committed")
      return async () => undefined
    },
    async del() {
      throw new S3StorageError("delete", "deletion-disabled")
    },
  }
}

/**
 * A create-only presigned PUT for one object, valid for a few minutes. It pins the key, the exact content type, the exact
 * byte length and `If-None-Match: *`; any other header or size makes S3 reject the signature, and an existing key can never
 * be replaced. Uploads only: there is no presigned GET anywhere (reads go through the app). The target carries a signed URL,
 * so it must never be logged or stored; it is returned to the one caller that asked for it.
 */
export async function createPresignedUpload(input: {
  store: S3Store
  pathname: string
  contentType: string
  fileSize: number
  expiresInSeconds: number
}): Promise<PresignedUploadTarget> {
  if (!Number.isInteger(input.fileSize) || input.fileSize < 1) throw new Error("Invalid upload size")
  if (!Number.isInteger(input.expiresInSeconds) || input.expiresInSeconds < 1 || input.expiresInSeconds > 3600) {
    throw new Error("Presigned uploads must expire within one hour")
  }
  const key = s3ObjectKey(input.store, input.pathname)
  const { client, bucket } = getS3Client()
  const headers = {
    "If-None-Match": "*",
    "Content-Type": input.contentType,
    "Cache-Control": input.store === "public" ? PUBLIC_CACHE_CONTROL : PRIVATE_CACHE_CONTROL,
    "Content-Disposition": SAFE_CONTENT_DISPOSITION,
  }
  const url = await withS3Errors("presign", () => getSignedUrl(client, new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    IfNoneMatch: headers["If-None-Match"],
    ContentType: headers["Content-Type"],
    ContentLength: input.fileSize,
    CacheControl: headers["Cache-Control"],
    ContentDisposition: headers["Content-Disposition"],
  }), {
    expiresIn: input.expiresInSeconds,
    signableHeaders: new Set([...Object.keys(headers).map((name) => name.toLowerCase()), "content-length"]),
  }))
  // Browsers and curl supply Content-Length themselves from the raw file body.
  return { method: "PUT", url, headers }
}

export type S3ObjectHead = { contentType: string | undefined; contentLength: number | undefined; etag: string | undefined }

/** HEAD of a public object (key without the `public/` prefix). Null when it does not exist. */
export async function headPublicObject(key: string): Promise<S3ObjectHead | null> {
  const { client, bucket } = getS3Client()
  const Key = s3ObjectKey("public", key)
  return withS3Errors("head", async () => {
    try {
      const result = await client.send(new HeadObjectCommand({ Bucket: bucket, Key }))
      return { contentType: result.ContentType, contentLength: result.ContentLength, etag: result.ETag }
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  })
}

export type PublicObjectRead =
  | { kind: "ok"; result: GetObjectCommandOutput }
  | { kind: "not-found" }
  | { kind: "not-modified"; etag: string | undefined }
  | { kind: "invalid-range" }

/** Streams a public object, passing a single `Range` and `If-None-Match` through to S3. */
export async function getPublicObject(key: string, options: { range?: string; ifNoneMatch?: string } = {}): Promise<PublicObjectRead> {
  const { client, bucket } = getS3Client()
  const Key = s3ObjectKey("public", key)
  return withS3Errors("get", async () => {
    try {
      const result = await client.send(new GetObjectCommand({
        Bucket: bucket,
        Key,
        ...(options.range ? { Range: options.range } : {}),
        ...(options.ifNoneMatch ? { IfNoneMatch: options.ifNoneMatch } : {}),
      }))
      return { kind: "ok" as const, result }
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode
      const name = (error as { name?: string } | null)?.name
      if (status === 304 || name === "NotModified") return { kind: "not-modified" as const, etag: options.ifNoneMatch }
      if (status === 416 || name === "InvalidRange") return { kind: "invalid-range" as const }
      if (isNotFound(error)) return { kind: "not-found" as const }
      throw error
    }
  })
}

/**
 * Delete one feedback attachment from the public store. Narrower than anything else here on purpose: only inside the guarded
 * release (`delete-guard.ts`), only a `feedback/` key, only the public prefix. Everything else stays `deletion-disabled`.
 */
export async function deleteGuardedFeedbackObject(key: string): Promise<void> {
  if (!insideGuardedRelease() || !key.startsWith("feedback/")) throw new S3StorageError("delete", "deletion-disabled")
  const { client, bucket } = getS3Client()
  const Key = s3ObjectKey("public", key)
  await withS3Errors("delete", () => client.send(new DeleteObjectCommand({ Bucket: bucket, Key })))
}
