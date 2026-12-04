/**
 * What a configured preview domain implies about how its links are reached, and whether it is safe to serve untrusted app content from.
 *
 * A previewed app is untrusted code the agent wrote or cloned. It runs on `<ticket>.<PREVIEW_DOMAIN>`; its own browser origin is that exact
 * host, so it cannot read Compass's cookies or storage directly. What it CAN do from a host on the same registrable domain as Compass is set
 * a cookie for the parent domain (`Domain=example.com`), which the browser then sends to Compass ("cookie tossing"), and send same-site
 * requests that SameSite=Lax/Strict cookies do not stop. So the preview domain must not share a site with Compass. This module cannot read the
 * public suffix list, so it uses the conservative approximation "same last two labels" and fails closed; the operator can override with
 * LIVE_PREVIEW_ALLOW_SAME_SITE=1 once they have a real answer (a separate registrable domain is the right one).
 *
 * Production previews are `https` (wildcard certificate in front of the preview service). A developer running the service locally has no
 * certificate, so a loopback domain is the one case that is plain `http`. The scheme is derived ONLY from the domain, never from a separate
 * setting, so a deployment cannot be downgraded by configuration: the domain has to be `localhost` or a subdomain of it, which browsers
 * resolve to the loopback address without DNS.
 *
 * `PREVIEW_DOMAIN` may carry a port (`preview.localhost:3012`) for the local case. Matching a request's Host against the domain compares host
 * names only, so the port never has to appear in a ticket label.
 */

/** `localhost` or `<labels>.localhost`, optionally with a port. Anything else (including `localhost.example.com`) is not local. */
const LOCAL_PREVIEW_DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*localhost(?::[0-9]{1,5})?$/
/** A DNS name of at least two labels, or a local one; no scheme, path, wildcard or credentials. A port is only meaningful for a local domain. */
const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export function isLocalPreviewDomain(domain: string): boolean {
  return LOCAL_PREVIEW_DOMAIN.test(domain.trim().toLowerCase())
}

/** `https` unless the domain is a loopback domain, in which case `http`. */
export function previewScheme(domain: string): "https" | "http" {
  return isLocalPreviewDomain(domain) ? "http" : "https"
}

/** The domain without a port, lowercase: what a Host header's name part is compared against. */
export function previewDomainHostname(domain: string): string {
  return domain.trim().toLowerCase().replace(/:\d+$/, "")
}

/** A local domain, or a plain DNS name. Rejects anything with a scheme, path, wildcard, whitespace or (for a public name) a port. */
export function isValidPreviewDomain(domain: string): boolean {
  const value = domain.trim().toLowerCase()
  return isLocalPreviewDomain(value) || DNS_NAME.test(value)
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

/** The host of an app URL (no port), lowercase, or null when it is not a URL. */
export function appHostname(appUrl: string | undefined): string | null {
  if (!appUrl?.trim()) return null
  try {
    return new URL(appUrl.trim()).hostname.toLowerCase()
  } catch {
    return null
  }
}

const lastTwoLabels = (host: string) => host.split(".").slice(-2).join(".")

/**
 * Whether serving untrusted content from `previewDomain` would put it on the same site as the Compass host `appHost`.
 * Conservative on purpose: the same last two labels count as the same site, so two hosts under a public suffix such as `vercel.app` or
 * `co.uk` are treated as one site even though browsers keep them apart (a false refusal, never a false pass). An unknown app host also counts, because
 * "cannot tell" must not read as "safe". The one exception is a local preview domain next to a loopback app, which is a developer's machine.
 */
export function previewDomainSharesSiteWithApp(previewDomain: string, appHost: string | null): boolean {
  const preview = previewDomainHostname(previewDomain)
  if (isLocalPreviewDomain(preview)) return appHost !== null && !LOOPBACK_HOSTS.has(appHost)
  if (!appHost) return true
  if (LOOPBACK_HOSTS.has(appHost)) return false
  return lastTwoLabels(preview) === lastTwoLabels(appHost)
}
