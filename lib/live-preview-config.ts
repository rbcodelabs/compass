/**
 * Whether the live preview is on and safely configured. Kept free of database and sandbox imports so the agent prompt (lib/agent-github-access.ts)
 * can ask without pulling the rest of lib/live-preview.ts in.
 *
 * Configuration (all environment variables; nothing is set by default, and with none set the feature does not exist):
 *   LIVE_PREVIEW_ENABLED=1            the feature flag; any other value, or unset, is off
 *   PREVIEW_DOMAIN                    where tickets live, `<ticket>.<PREVIEW_DOMAIN>`; a different registrable domain from Compass, or `x.localhost:3012` for local http
 *   PREVIEW_TICKET_SECRET             at least 32 characters, shared with whatever serves PREVIEW_DOMAIN: it signs the hostname tickets
 *   NEXT_PUBLIC_APP_URL               already used elsewhere; here it is how the same-site check learns Compass's host
 *   LIVE_PREVIEW_ALLOW_SAME_SITE=1    accept a PREVIEW_DOMAIN on the same site as Compass (cookie-tossing risk, see lib/preview-domain.ts)
 */

import { appHostname, isValidPreviewDomain, previewDomainSharesSiteWithApp } from "@/lib/preview-domain"
import { PREVIEW_TICKET_MAX_SECONDS } from "@/lib/preview-ticket"

/** How long a preview link works. Bearer URL: whoever has it can use the preview until then. */
export const PREVIEW_LINK_SECONDS = Math.min(2 * 60 * 60, PREVIEW_TICKET_MAX_SECONDS)
/** Shorter secrets are refused: the ticket MAC is only as strong as this key. */
export const PREVIEW_TICKET_SECRET_MIN_LENGTH = 32

export type LivePreviewConfig = { domain: string; secret: string }
export type LivePreviewConfigStatus =
  | { ok: true; config: LivePreviewConfig }
  | { ok: false; reason: "disabled" | "not_configured" | "invalid_domain" | "weak_secret" | "same_site" }

/** The feature flag. Off unless it is exactly "1": a deployment gets no preview, no route answer and no prompt text by default. */
export function livePreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LIVE_PREVIEW_ENABLED?.trim() === "1"
}

/**
 * Why the preview is (not) available. The domain must be a plain DNS name (or a localhost domain), the secret at least 32 characters, and the
 * preview domain must not share a site with the Compass host (NEXT_PUBLIC_APP_URL), because the previewed app is untrusted code: see
 * lib/preview-domain.ts. LIVE_PREVIEW_ALLOW_SAME_SITE=1 overrides only that last check and is for operators who know their domains are separate sites.
 */
export function livePreviewConfigStatus(env: NodeJS.ProcessEnv = process.env): LivePreviewConfigStatus {
  if (!livePreviewEnabled(env)) return { ok: false, reason: "disabled" }
  const domain = env.PREVIEW_DOMAIN?.trim().toLowerCase()
  const secret = env.PREVIEW_TICKET_SECRET?.trim()
  if (!domain || !secret) return { ok: false, reason: "not_configured" }
  if (!isValidPreviewDomain(domain)) return { ok: false, reason: "invalid_domain" }
  if (secret.length < PREVIEW_TICKET_SECRET_MIN_LENGTH) return { ok: false, reason: "weak_secret" }
  if (env.LIVE_PREVIEW_ALLOW_SAME_SITE?.trim() !== "1" && previewDomainSharesSiteWithApp(domain, appHostname(env.NEXT_PUBLIC_APP_URL))) {
    return { ok: false, reason: "same_site" }
  }
  return { ok: true, config: { domain, secret } }
}

/** Null when the feature is off or not safely configured (the feature is then invisible, not broken). */
export function livePreviewConfig(env: NodeJS.ProcessEnv = process.env): LivePreviewConfig | null {
  const status = livePreviewConfigStatus(env)
  return status.ok ? status.config : null
}
