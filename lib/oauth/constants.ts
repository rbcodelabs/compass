/**
 * Issuer, canonical resource URI, and scope vocabulary for Compass's OAuth
 * authorization server.
 *
 * Framework-free and DB-free on purpose: the `.well-known` documents that will
 * consume these have a hard 10 s client timeout (see
 * docs/design/mcp-oauth-discovery.md, "Latency risk"), so nothing in this
 * module may reach for a database or a request context.
 */
import { isLanHttpOrigin, trustedCompassBaseUrl } from "@/lib/compass-url"

/** Read-only MCP tool access. */
export const SCOPE_MCP_READ = "mcp:read"
/** Mutating MCP tool access. */
export const SCOPE_MCP_WRITE = "mcp:write"
export const SCOPE_API_READ = "api:read"
export const SCOPE_API_WRITE = "api:write"
/**
 * Advertised so clients that gate refresh-token requests on it (Claude) ask
 * for one. Compass issues a refresh token for every authorization-code grant
 * regardless — the Geode broker never requests this scope and still depends on
 * refresh to recover from an upstream 401.
 */
export const SCOPE_OFFLINE_ACCESS = "offline_access"

/**
 * `scopes_supported` for the **authorization server** metadata document.
 *
 * Deliberately short: a client that receives no `scope` parameter in the 401
 * challenge requests everything listed here, so each extra entry is consent
 * surface granted by default.
 */
export const SUPPORTED_SCOPES = [SCOPE_MCP_READ, SCOPE_MCP_WRITE, SCOPE_API_READ, SCOPE_API_WRITE, SCOPE_OFFLINE_ACCESS] as const

/**
 * `scopes_supported` for the **protected resource** metadata document. A
 * different file from the AS metadata, and the spec's "SHOULD NOT advertise
 * offline_access" guidance applies to this one only — hence the split.
 */
export const RESOURCE_SCOPES = [SCOPE_MCP_READ, SCOPE_MCP_WRITE] as const
export const API_RESOURCE_SCOPES = [SCOPE_API_READ, SCOPE_API_WRITE] as const
/** Backward-compatible DCR default for clients that predate the REST audience. */
export const DEFAULT_CLIENT_SCOPES = [SCOPE_MCP_READ, SCOPE_MCP_WRITE, SCOPE_OFFLINE_ACCESS] as const

export type SupportedScope = (typeof SUPPORTED_SCOPES)[number]

export function isSupportedScope(scope: string): scope is SupportedScope {
  return (SUPPORTED_SCOPES as readonly string[]).includes(scope)
}

/**
 * Splits an OAuth `scope` string on ASCII whitespace (RFC 6749 §3.3 makes it a
 * space-delimited list) and de-duplicates while preserving first-seen order.
 */
export function parseScope(raw: string | null | undefined): string[] {
  if (!raw) return []
  return [...new Set(raw.split(/\s+/).filter((entry) => entry.length > 0))]
}

/** Inverse of `parseScope`, de-duplicating so round-tripping is stable. */
export function formatScope(scopes: readonly string[]): string {
  return [...new Set(scopes.filter((entry) => entry.length > 0))].join(" ")
}

/** The subset of a requested scope string Compass is willing to grant. */
export function filterSupportedScopes(raw: string | null | undefined): SupportedScope[] {
  return parseScope(raw).filter(isSupportedScope)
}

export function scopesForResource(resource: string): readonly SupportedScope[] {
  return resource === apiResourceUri() ? API_RESOURCE_SCOPES : RESOURCE_SCOPES
}

export function filterScopesForResource(raw: string | null | undefined, resource: string): SupportedScope[] {
  const allowed = new Set<string>([...scopesForResource(resource), SCOPE_OFFLINE_ACCESS])
  return filterSupportedScopes(raw).filter((scope) => allowed.has(scope))
}

export function scopesSatisfy(granted: readonly string[], required: typeof SCOPE_MCP_READ | typeof SCOPE_MCP_WRITE | typeof SCOPE_API_READ | typeof SCOPE_API_WRITE): boolean {
  if (granted.includes(required)) return true
  return (required === SCOPE_MCP_READ && granted.includes(SCOPE_MCP_WRITE)) ||
    (required === SCOPE_API_READ && granted.includes(SCOPE_API_WRITE))
}

/**
 * The OAuth issuer identifier: origin only, no path, no trailing slash.
 *
 * Clients **MUST** byte-compare the `issuer` in the metadata document against
 * the issuer they derived the URL from, so this value cannot drift between the
 * document and the URL it was served at. `trustedCompassBaseUrl()` already
 * resolves preview deploys via `VERCEL_BRANCH_URL`, which is stable per branch
 * (unlike `VERCEL_URL`, which changes per deployment).
 */
export function oauthIssuer(): string {
  return assertCanonical(trustedCompassBaseUrl().origin)
}

/**
 * The canonical resource URI this authorization server mints tokens for —
 * the RFC 8707 audience, and the `resource` field of the protected-resource
 * metadata document.
 *
 * Must equal the MCP endpoint URL exactly as a user types it: HTTPS, no
 * fragment, no trailing slash.
 */
export function mcpResourceUri(): string {
  return assertCanonical(new URL("/api/mcp", trustedCompassBaseUrl()).toString())
}

export function apiResourceUri(): string {
  return assertCanonical(new URL("/api/v1", trustedCompassBaseUrl()).toString())
}

/**
 * Guards the two shape rules the spec puts on both identifiers. HTTP is
 * tolerated only on loopback, matching the local-development carve-out
 * `lib/compass-url.ts` already makes for `NEXT_PUBLIC_APP_URL`, and on the
 * private-host origin of a fully enabled self-hosted LAN deployment (the same
 * gate `trustedCompassBaseUrl()` uses), without which in-app agent tool calls
 * to /api/mcp cannot validate their bearer token there.
 */
function assertCanonical(value: string): string {
  const url = new URL(value)
  if (url.hash) throw new Error("OAuth identifiers must not contain a fragment.")
  if (value.endsWith("/")) throw new Error("OAuth identifiers must not have a trailing slash.")
  const loopback = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)
  if (url.protocol !== "https:" && !loopback && !isLanHttpOrigin(url.origin)) {
    throw new Error("OAuth identifiers must use HTTPS (except local development).")
  }
  return value
}
