import { randomUUID } from "node:crypto"
import { GetObjectCommand } from "@aws-sdk/client-s3"
import { isPublicFileKey, parsePublicFileUrl, publicFileUrl } from "@/lib/public-file-keys"
import type { PublicFileStore } from "@/lib/storage/public-store"
import { deleteGuardedFeedbackObject, getS3Client, putObjectIfAbsent, s3ObjectKey, SAFE_CONTENT_DISPOSITION } from "@/lib/storage/s3"
import { insideGuardedRelease } from "@/lib/storage/delete-guard"
import { isNotFound, S3StorageError, withS3Errors } from "@/lib/storage/s3-errors"

/**
 * {@link PublicFileStore} on the S3 backend. The bucket stays private: "public" files live under the `public/` prefix and
 * the URL a caller gets back is an app-relative route (`/api/files/public/<key>`), never a bucket or presigned URL.
 * Nothing serves that route yet; it is added separately and only for the S3 backend.
 *
 * Which key a file gets:
 * - `addRandomSuffix: false` stores at exactly the pathname given, and only if that pathname is already a valid public
 *   key (random UUID included). The import journal and the feedback upload paths mint such pathnames server-side.
 * - Otherwise a fresh server-generated UUID replaces whatever leading id or timestamp the pathname had, and the file name
 *   is sanitized. A caller-supplied value therefore never decides the unguessable part of a key.
 * A pathname that cannot become a valid key throws instead of storing an object nothing could serve.
 *
 * Writes are create-only (`If-None-Match: *`): an existing object is never replaced. Delete is not enabled here: it
 * is possible only inside the guarded release in `lib/feedback-attachment-ownership.ts` (see `delete-guard.ts`).
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const LEADING = new RegExp(`^(?:${UUID}|\\d+)-(.+)$`, "i")
const EMBED_CAPTURE = /^capture(?:-[0-9a-f-]{36})?\.(jpg|png|webp)$/i
const MAX_NAME = 255 - 37

/** The public key for a Blob-style pathname, minting a fresh UUID. Throws when the pathname has no valid shape. */
export function publicKeyForPathname(pathname: string): string {
  const parts = pathname.split("/")
  const last = parts.pop() ?? ""
  let key: string
  if (parts[0] === "embed-feedback") {
    const match = EMBED_CAPTURE.exec(last)
    if (!match) throw new Error("Not a public file pathname")
    key = [...parts, `capture-${randomUUID()}.${match[1]!.toLowerCase()}`].join("/")
  } else {
    const match = LEADING.exec(last)
    let name = (match ? match[1]! : last).replace(/[^a-zA-Z0-9._-]/g, "_") // same rule as sanitizeFeedbackAttachmentFilename
    if (parts[0] === "branding") name = name.slice(0, 100) || "logo"
    name = name.slice(0, MAX_NAME) || "file"
    key = [...parts, `${randomUUID()}-${name}`].join("/")
  }
  if (!isPublicFileKey(key)) throw new Error("Not a public file pathname")
  return key
}

export const s3PublicFileStore: PublicFileStore = {
  async put(pathname, body, options = {}) {
    const key = options.addRandomSuffix === false ? pathname : publicKeyForPathname(pathname)
    if (!isPublicFileKey(key)) throw new Error("Not a public file pathname")
    const bytes = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body
    // A Blob carries its own type; callers that pass a File rely on that, as they do with Vercel Blob.
    const contentType = options.contentType ?? (body instanceof Blob && body.type ? body.type : "application/octet-stream")
    const { client, bucket } = getS3Client()
    const created = await putObjectIfAbsent(client, {
      Bucket: bucket,
      Key: s3ObjectKey("public", key),
      Body: bytes,
      ContentType: contentType,
      // Objects can be removed while their URLs are still known, so nothing may be cached on the strength of the object.
      CacheControl: "no-store",
      ContentDisposition: SAFE_CONTENT_DISPOSITION,
    })
    if (!created) throw new Error("Public file already exists")
    return { url: publicFileUrl(key) }
  },
  /**
   * Refuses unless called from the guarded release in lib/feedback-attachment-ownership.ts, and then only for the exact
   * app-route form of a `feedback/` key. Anything else (including a foreign or malformed URL) is refused, not skipped.
   */
  async delete(urls) {
    const keys = urls.map((url) => parsePublicFileUrl(url))
    if (!insideGuardedRelease() || keys.some((key) => key === null || !key.startsWith("feedback/"))) {
      throw new S3StorageError("delete", "deletion-disabled")
    }
    for (const key of keys) await deleteGuardedFeedbackObject(key as string)
  },
  async fetch(url) {
    // Only the exact app-route form is read. An absolute or foreign URL is never fetched by the server.
    const key = parsePublicFileUrl(url)
    if (!key) return null
    const { client, bucket } = getS3Client()
    return withS3Errors("get", async () => {
      try {
        const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: s3ObjectKey("public", key) }))
        if (!result.Body) return null
        return {
          bytes: await result.Body.transformToByteArray(),
          contentType: result.ContentType ?? "application/octet-stream",
        }
      } catch (error) {
        if (isNotFound(error)) return null
        throw error
      }
    })
  },
}
