/**
 * Storage backend selection. One place decides where bytes go.
 *
 * `COMPASS_STORAGE_BACKEND=s3` is the only switch that turns the S3 backend on. Unset (or `blob`) means "exactly what
 * Compass did before this setting existed": the existing selection in `lib/artifact-storage.ts` and
 * `lib/storage/public-store.ts`, untouched. Any other value throws at first use; nothing falls back silently.
 *
 * Setting `COMPASS_S3_BUCKET` (or any other `COMPASS_S3_*` variable) without `COMPASS_STORAGE_BACKEND=s3` does nothing.
 */

type Env = Record<string, string | undefined>

export type StorageBackend = "default" | "s3"

export function resolveStorageBackend(env: Env = process.env): StorageBackend {
  const raw = env.COMPASS_STORAGE_BACKEND?.trim().toLowerCase()
  if (!raw || raw === "blob") return "default"
  if (raw === "s3") return "s3"
  throw new Error(`COMPASS_STORAGE_BACKEND must be "s3" (or unset) (got "${raw.slice(0, 40)}")`)
}

/** True only when the operator explicitly selected S3. Never throws; an unknown value is "not S3". */
export function s3BackendSelected(env: Env = process.env): boolean {
  try {
    return resolveStorageBackend(env) === "s3"
  } catch {
    return false
  }
}

export type S3Config = {
  bucket: string
  region: string | undefined
  forcePathStyle: boolean
}

const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

/**
 * S3 settings. Requires `COMPASS_STORAGE_BACKEND=s3` and a bucket; the region falls through to the standard AWS chain
 * (`AWS_REGION`, shared config) rather than inventing a default. Credentials are never read here (see `s3-credentials.ts`).
 *
 * `AWS_ENDPOINT_URL_S3` (read by the SDK itself) plus `COMPASS_S3_FORCE_PATH_STYLE=1` point the client at an S3-compatible
 * server such as MinIO. They exist for local verification and are off unless set.
 */
export function s3Config(env: Env = process.env): S3Config {
  if (resolveStorageBackend(env) !== "s3") {
    throw new Error("S3 storage is not selected: set COMPASS_STORAGE_BACKEND=s3")
  }
  const bucket = env.COMPASS_S3_BUCKET?.trim()
  if (!bucket) throw new Error("S3 storage is not configured: COMPASS_STORAGE_BACKEND=s3 requires COMPASS_S3_BUCKET")
  if (!BUCKET_NAME.test(bucket)) throw new Error("COMPASS_S3_BUCKET is not a valid S3 bucket name")
  return {
    bucket,
    region: env.COMPASS_S3_REGION?.trim() || env.AWS_REGION?.trim() || undefined,
    forcePathStyle: env.COMPASS_S3_FORCE_PATH_STYLE?.trim() === "1",
  }
}
