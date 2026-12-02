import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import type { AppPrismaClient } from "@/lib/db"

/**
 * LAN sign-in for a SELF-HOSTED Compass (deploy/selfhost). It replaces the Resend magic link on a private network where no mail
 * service exists. It is not part of the Vercel product and must never run there.
 *
 * Everything is fail-closed and off by default. `lanSigninStatus()` is enabled only when ALL hold:
 *   1. COMPASS_LAN_SIGNIN is exactly "1";
 *   2. no Vercel / managed-database / preview-automation marker is present (VERCEL, VERCEL_ENV, VERCEL_URL, PGHOST, AWS_ROLE_ARN,
 *      PREVIEW_AUTOMATION_ENABLED, PREVIEW_DATABASE_MODE). "Production" here means a Vercel deployment: the self-hosted stack sets
 *      COMPASS_ENV=production only to select the compass_prod schema, and no Vercel variable;
 *   3. COMPASS_ENV is set explicitly and is not "preview";
 *   4. COMPASS_LAN_SIGNIN_CODE is at least 20 characters (a shared passphrase, never logged);
 *   5. COMPASS_LAN_SIGNIN_EMAILS lists the exact addresses allowed to sign in (no open registration);
 *   6. NEXT_PUBLIC_APP_URL is an http(s) URL on a private/LAN/tailnet host.
 * instrumentation.ts refuses to start the server when the flag is "1" but any condition fails, so a stray flag on Vercel is loud
 * rather than silently inert.
 */
export const LAN_SIGNIN_MIN_CODE_LENGTH = 20
export const LAN_SIGNIN_SESSION_MS = 30 * 24 * 60 * 60 * 1000
const SESSION_TOKEN_PREFIX = "lansignin_"

type Env = Record<string, string | undefined>

const FORBIDDEN_ENV = [
  "VERCEL",
  "VERCEL_ENV",
  "VERCEL_URL",
  "PGHOST",
  "AWS_ROLE_ARN",
  "PREVIEW_AUTOMATION_ENABLED",
  "PREVIEW_DATABASE_MODE",
] as const

const PRIVATE_SUFFIXES = [".lan", ".local", ".home.arpa", ".internal", ".ts.net"]

/** Loopback, RFC 1918, link-local and Tailscale CGNAT IPv4; ::1; `localhost`; single-label names; common private suffixes. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")
  if (!host) return false
  if (host === "localhost" || host === "::1") return true
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (ipv4.slice(1).some((part) => Number(part) > 255)) return false
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
  }
  if (host.includes(":")) return false // other IPv6 literals are not treated as private
  if (!host.includes(".")) return true
  return PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

export type LanSigninStatus =
  | { enabled: true; appUrl: URL; secure: boolean; emails: ReadonlySet<string> }
  | { enabled: false; requested: boolean; reason: string }

export function parseAllowedEmails(raw: string | undefined): Set<string> {
  const emails = new Set<string>()
  for (const part of (raw ?? "").split(",")) {
    const email = part.trim().toLowerCase()
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) emails.add(email)
  }
  return emails
}

export function lanSigninStatus(env: Env = process.env): LanSigninStatus {
  if (env.COMPASS_LAN_SIGNIN !== "1") return { enabled: false, requested: false, reason: "COMPASS_LAN_SIGNIN is not 1" }
  const off = (reason: string): LanSigninStatus => ({ enabled: false, requested: true, reason })
  const forbidden = FORBIDDEN_ENV.filter((name) => env[name]?.trim())
  if (forbidden.length > 0) return off(`not allowed with ${forbidden.join(", ")} set`)
  const compassEnv = env.COMPASS_ENV?.trim()
  if (!compassEnv) return off("COMPASS_ENV must be set explicitly")
  if (compassEnv === "preview") return off("not allowed when COMPASS_ENV=preview")
  if ((env.COMPASS_LAN_SIGNIN_CODE ?? "").length < LAN_SIGNIN_MIN_CODE_LENGTH) {
    return off(`COMPASS_LAN_SIGNIN_CODE must be at least ${LAN_SIGNIN_MIN_CODE_LENGTH} characters`)
  }
  const emails = parseAllowedEmails(env.COMPASS_LAN_SIGNIN_EMAILS)
  if (emails.size === 0) return off("COMPASS_LAN_SIGNIN_EMAILS must list at least one valid email")
  let appUrl: URL
  try {
    appUrl = new URL(env.NEXT_PUBLIC_APP_URL ?? "")
  } catch {
    return off("NEXT_PUBLIC_APP_URL must be a valid URL")
  }
  if (appUrl.protocol !== "https:" && appUrl.protocol !== "http:") return off("NEXT_PUBLIC_APP_URL must be http(s)")
  if (!isPrivateHost(appUrl.hostname)) return off("NEXT_PUBLIC_APP_URL must be a private/LAN host")
  return { enabled: true, appUrl, secure: appUrl.protocol === "https:", emails }
}

export function isLanSigninEnabled(env: Env = process.env): boolean {
  return lanSigninStatus(env).enabled
}

/** Throws at server start when the flag is on but a safety condition fails. Called from instrumentation.ts. */
export function assertLanSigninConfigured(env: Env = process.env): void {
  const status = lanSigninStatus(env)
  if (!status.enabled && status.requested) throw new Error(`COMPASS_LAN_SIGNIN=1 refused: ${status.reason}.`)
}

/** Constant-time access-code check over fixed-length digests; unset/blank fails closed. */
export function verifyLanSigninCode(submitted: unknown, env: Env = process.env): boolean {
  const expected = env.COMPASS_LAN_SIGNIN_CODE
  if (!expected || typeof submitted !== "string" || submitted.length === 0) return false
  return timingSafeEqual(createHash("sha256").update(expected).digest(), createHash("sha256").update(submitted).digest())
}

/** Double-submit CSRF token for the LAN sign-in form. Browsers omit Sec-Fetch-* on plain-HTTP LAN origins and Compass sends
 * `Referrer-Policy: no-referrer` (so `Origin: null`), so request headers alone cannot tell a same-site form post from a forged one. */
export const LAN_CSRF_COOKIE = "compass-lan-csrf"
export const LAN_CSRF_FIELD = "csrf"
/** Header the proxy uses to hand a freshly issued token to the /login render (it cannot read the cookie it is setting). */
export const LAN_CSRF_REQUEST_HEADER = "x-compass-lan-csrf"
export const LAN_CSRF_MAX_AGE_SECONDS = 2 * 60 * 60
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

export function newLanCsrfToken(): string {
  return randomBytes(32).toString("base64url")
}

export function isWellFormedLanCsrfToken(value: unknown): value is string {
  return typeof value === "string" && CSRF_TOKEN_PATTERN.test(value)
}

export function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=")
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return null
}

/** Constant-time compare of the cookie and the form field; a missing, malformed or mismatched pair fails. */
export function lanCsrfPairValid(cookieValue: unknown, fieldValue: unknown): boolean {
  if (!isWellFormedLanCsrfToken(cookieValue) || !isWellFormedLanCsrfToken(fieldValue)) return false
  return timingSafeEqual(createHash("sha256").update(cookieValue).digest(), createHash("sha256").update(fieldValue).digest())
}

/**
 * Additional signal on top of the CSRF token: when the browser sends fetch metadata it must say `same-origin`, and a real Origin
 * must match the Host. A missing or literal `null` Origin is NOT accepted as proof on its own; the token is what authorises.
 */
export function sameSiteRequest(secFetchSite: string | null, origin: string | null, host: string): boolean {
  if (secFetchSite !== null && secFetchSite !== "same-origin") return false
  if (origin !== null && origin !== "null") {
    try {
      return new URL(origin).host === host
    } catch {
      return false
    }
  }
  return true
}

/** Auth.js's session cookie name for the scheme the app is served on. */
export function lanSessionCookieName(secure: boolean): string {
  return secure ? "__Secure-authjs.session-token" : "authjs.session-token"
}

/** Failed attempts per client in a sliding window; in-memory (single self-hosted instance). */
const MAX_FAILURES = 5
const WINDOW_MS = 10 * 60 * 1000
const failures = new Map<string, number[]>()

export function lanSigninRateLimited(client: string, now = Date.now()): boolean {
  const recent = (failures.get(client) ?? []).filter((at) => now - at < WINDOW_MS)
  if (recent.length === 0) failures.delete(client)
  else failures.set(client, recent)
  return recent.length >= MAX_FAILURES
}

export function recordLanSigninFailure(client: string, now = Date.now()): void {
  const recent = (failures.get(client) ?? []).filter((at) => now - at < WINDOW_MS)
  recent.push(now)
  failures.set(client, recent)
  if (failures.size > 1000) for (const key of failures.keys()) { failures.delete(key); break }
}

export function resetLanSigninRateLimit(): void {
  failures.clear()
}

/** Upserts the allowlisted user and issues an ordinary Auth.js database session (the adapter reads it like any other). */
export async function issueLanSigninSession(prisma: AppPrismaClient, email: string, now = new Date()) {
  const user = await prisma.user.upsert({
    where: { email },
    update: {},
    create: { email, name: email.split("@")[0], emailVerified: now },
  })
  const sessionToken = `${SESSION_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`
  const expiresAt = new Date(now.getTime() + LAN_SIGNIN_SESSION_MS)
  await prisma.session.create({ data: { sessionToken, userId: user.id, expires: expiresAt } })
  return { sessionToken, expiresAt }
}
