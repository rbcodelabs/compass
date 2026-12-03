/**
 * Refuses browser writes that a sibling host on the same registrable domain sends with the user's session cookie.
 *
 * A browser sets `Sec-Fetch-Site` on every request and page script cannot change it. Compass is only written to from its own origin
 * (`same-origin`). A write marked `same-site` comes from another host on the same registrable domain (for example one serving
 * untrusted agent-written or third-party content) and would otherwise carry the SameSite=Lax session cookie.
 *
 * Only requests that carry a Cookie header are refused: a request with no cookie cannot ride the session, and the bearer-authenticated
 * cross-origin routes (/api/embed, /api/oauth, /api/mcp, /api/v1) are called without cookies by design. Non-browser clients send no
 * `Sec-Fetch-Site`; cross-site writes never receive Lax cookies; reads are untouched.
 *
 * Used by proxy.ts for every proxied route, and called directly by routes the proxy matcher excludes (/api/workspace-import/).
 */
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

export function isSameSiteCookieWrite(method: string, headers: Headers): boolean {
  return UNSAFE_METHODS.has(method.toUpperCase()) && headers.get("sec-fetch-site") === "same-site" && headers.has("cookie")
}

export function sameSiteWriteRefusal(): Response {
  return new Response("Forbidden", { status: 403, headers: { "cache-control": "private, no-store" } })
}

/** Returns the 403 response when the request is a same-site cookie-bearing write, otherwise null. */
export function refuseSameSiteWrite(req: Request): Response | null {
  return isSameSiteCookieWrite(req.method, req.headers) ? sameSiteWriteRefusal() : null
}
