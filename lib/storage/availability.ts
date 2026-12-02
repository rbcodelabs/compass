import { resolveStorageBackend } from "@/lib/storage/config"

/**
 * Whether this deployment can issue direct feedback attachment uploads, and if not, why. The reason names the missing
 * configuration so an operator is told, not left with a silent "unavailable".
 *
 * - Vercel Blob (default): the public store token.
 * - S3 (`COMPASS_STORAGE_BACKEND=s3`): a bucket and an explicit `FEEDBACK_UPLOAD_RECEIPT_SECRET`. There is no Blob token to
 *   fall back on for signing receipts, and a receipt secret must not be guessed.
 */
export function feedbackAttachmentsUnavailableReason(env: Record<string, string | undefined> = process.env): string | null {
  let backend: ReturnType<typeof resolveStorageBackend>
  try {
    backend = resolveStorageBackend(env)
  } catch {
    return "COMPASS_STORAGE_BACKEND is not a supported value"
  }
  if (backend === "s3") {
    if (!env.COMPASS_S3_BUCKET?.trim()) return "COMPASS_S3_BUCKET is not set"
    if (!feedbackUploadReceiptSecret(env)) return "FEEDBACK_UPLOAD_RECEIPT_SECRET is not set (required with COMPASS_STORAGE_BACKEND=s3)"
    return null
  }
  return env.BLOB_READ_WRITE_TOKEN ? null : "BLOB_READ_WRITE_TOKEN is not set"
}

export function feedbackAttachmentsAvailable(env: Record<string, string | undefined> = process.env): boolean {
  return feedbackAttachmentsUnavailableReason(env) === null
}

/** The key that signs feedback upload receipts. Falls back to the Blob token only on the Blob backend, as it always did. */
export function feedbackUploadReceiptSecret(env: Record<string, string | undefined> = process.env): string | undefined {
  const explicit = env.FEEDBACK_UPLOAD_RECEIPT_SECRET
  if (explicit !== undefined) return explicit || undefined
  try {
    if (resolveStorageBackend(env) === "s3") return undefined
  } catch {
    return undefined
  }
  return env.BLOB_READ_WRITE_TOKEN
}
