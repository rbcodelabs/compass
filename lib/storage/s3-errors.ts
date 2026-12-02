/**
 * Provider errors are wrapped before they leave `lib/storage/`. An AWS SDK error carries the bucket, the key and request
 * ids in its message, its `$metadata` and its `$response`, and `console.error(error)` prints all of them. Nothing here
 * keeps the original error: only an operation name and a stable, secret-free code survive.
 */

export type S3ErrorCode =
  | "access-denied"
  | "precondition-failed"
  | "not-configured"
  | "deletion-disabled"
  | "unavailable"

const MESSAGES: Record<S3ErrorCode, string> = {
  "access-denied":
    "S3 denied the request. The role is missing a permission, or the bucket policy blocks it. Check object get/put on the store prefixes and list on each prefix.",
  "precondition-failed": "S3 refused the write because the object already exists.",
  "not-configured": "S3 storage is not configured.",
  "deletion-disabled": "Deleting objects from S3 is not enabled in this version.",
  unavailable: "S3 request failed.",
}

export class S3StorageError extends Error {
  readonly code: S3ErrorCode
  readonly operation: string
  /** The HTTP status S3 answered with, when there was one. */
  readonly status: number | undefined

  constructor(operation: string, code: S3ErrorCode, status?: number) {
    super(`S3 ${operation} failed: ${MESSAGES[code]}`)
    this.name = "S3StorageError"
    this.operation = operation
    this.code = code
    this.status = status
  }
}

function describe(error: unknown): { name: string | undefined; status: number | undefined } {
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null
  return {
    name: typeof e?.name === "string" ? e.name : undefined,
    status: typeof e?.$metadata?.httpStatusCode === "number" ? e.$metadata.httpStatusCode : undefined,
  }
}

export function isNotFound(error: unknown): boolean {
  const { name, status } = describe(error)
  return name === "NoSuchKey" || name === "NotFound" || status === 404
}

export function isAccessDenied(error: unknown): boolean {
  const { name, status } = describe(error)
  return name === "AccessDenied" || name === "Forbidden" || status === 403
}

export function isPreconditionFailed(error: unknown): boolean {
  const { name, status } = describe(error)
  return name === "PreconditionFailed" || status === 412
}

/** Maps any thrown value to an {@link S3StorageError}. Configuration errors raised by this code pass through unchanged. */
export function redactS3Error(operation: string, error: unknown): S3StorageError {
  if (error instanceof S3StorageError) return error
  const { status } = describe(error)
  if (isAccessDenied(error)) return new S3StorageError(operation, "access-denied", status)
  if (isPreconditionFailed(error)) return new S3StorageError(operation, "precondition-failed", status)
  return new S3StorageError(operation, "unavailable", status)
}

/** Runs one provider call and rethrows any failure redacted. Not-found handling stays with the caller, inside `fn`. */
export async function withS3Errors<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    throw redactS3Error(operation, error)
  }
}
