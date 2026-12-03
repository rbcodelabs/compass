/**
 * Public-file naming on the S3 backend. Pure on purpose (no SDK, no `node:` imports) so it can be shared by the store,
 * the ownership checks and, later, the route allowlist, and stays trivially unit-testable.
 *
 * ## What "public" means here
 *
 * With the Vercel Blob backend, three kinds of object live in one public store and are readable by anyone holding the
 * unguessable URL: feedback attachments, embed element screenshots and workspace branding logos. With the S3 backend the
 * bucket is private, so those objects live under the `public/` prefix and a stored URL is an app-relative route,
 * `/api/files/public/<key>`.
 *
 * The exposure must not widen. A key is valid only if it matches one of the shapes below, and every shape carries a
 * random UUID that the server, not the caller, generated. Nothing else is a public-file key: a private prefix, a
 * traversal, a guessable name.
 *
 * This module only names and validates keys. It serves nothing.
 */

/** The only store the route form can name. Private stores are never reachable through it. */
export const PUBLIC_FILE_STORE = "public"
export const PUBLIC_FILE_ROUTE_PREFIX = `/api/files/${PUBLIC_FILE_STORE}/`

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
/** Opaque row ids (cuid / uuid). No dots, so a segment can never be `.` or `..`. */
const ID = "[A-Za-z0-9_-]{1,64}"
const MAX_FILENAME_LENGTH = 255
const NAME = `[A-Za-z0-9._-]{1,${MAX_FILENAME_LENGTH}}`
export const MAX_PUBLIC_FILE_SEGMENT_LENGTH = 36 + 1 + MAX_FILENAME_LENGTH

/** Whole-key, case-sensitive patterns. Fixed prefixes; no other segment can contain a slash. */
const PUBLIC_KEY_PATTERNS: readonly RegExp[] = [
  new RegExp(`^feedback/${ID}/${UUID}-${NAME}$`),
  new RegExp(`^embed-feedback/${ID}/${ID}/capture-${UUID}\\.(?:jpg|png|webp)$`),
  new RegExp(`^branding/${UUID}-${NAME}$`),
]

/** Hard ceiling, well under S3's 1024-byte key limit once the `public/` prefix is added. */
const MAX_PUBLIC_KEY_LENGTH = 600

/** True only for keys the server itself would mint for the public store. */
export function isPublicFileKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_PUBLIC_KEY_LENGTH) return false
  return PUBLIC_KEY_PATTERNS.some((pattern) => pattern.test(key))
}

/** `/api/files/public/<key>` for a validated key. Filename characters are already URL-safe. */
export function publicFileUrl(key: string): string {
  if (!isPublicFileKey(key)) throw new Error("Not a public file key")
  return `${PUBLIC_FILE_ROUTE_PREFIX}${key}`
}

/**
 * Inverse of {@link publicFileUrl}: the key a stored URL points at, or null when the value is anything other than the
 * exact relative route form. Absolute URLs, query strings, fragments and percent-escapes are all refused.
 */
export function parsePublicFileUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith(PUBLIC_FILE_ROUTE_PREFIX)) return null
  const key = value.slice(PUBLIC_FILE_ROUTE_PREFIX.length)
  return isPublicFileKey(key) ? key : null
}

/**
 * Whether the proxy may let this request through without a session. Matches the raw (still-encoded) pathname, so any `%`
 * fails and falls back to the login redirect; the route handler then validates again (two independent checks), and itself
 * answers 404 unless the S3 backend is selected.
 */
export function isPublicFilePath(pathname: string): boolean {
  return parsePublicFileUrl(pathname) !== null
}
