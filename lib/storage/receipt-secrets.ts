import { resolveStorageBackend } from "@/lib/storage/config"

/**
 * The key that signs private upload receipts (artifact HTML, workspace bundles). With Blob it falls back to the store token, as
 * it always did. With S3 there is no Blob token to fall back on, so `ARTIFACT_UPLOAD_RECEIPT_SECRET` must be set explicitly.
 * (Feedback receipts have their own secret: `feedbackUploadReceiptSecret` in `availability.ts`.)
 */
export function privateUploadReceiptSecret(): string | null {
  const explicit = process.env.ARTIFACT_UPLOAD_RECEIPT_SECRET?.trim()
  if (explicit) return explicit
  return resolveStorageBackend() === "s3" ? null : process.env.ARTIFACT_BLOB_READ_WRITE_TOKEN?.trim() || null
}
