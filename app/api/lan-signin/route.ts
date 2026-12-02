import { NextResponse } from "next/server"
import getPrisma from "@/lib/db"
import {
  isPrivateHost,
  issueLanSigninSession,
  lanSessionCookieName,
  lanSigninRateLimited,
  lanSigninStatus,
  recordLanSigninFailure,
  sameSiteRequest,
  verifyLanSigninCode,
} from "@/lib/lan-signin"
import { safeCallbackUrl } from "@/lib/safe-callback-url"

export const runtime = "nodejs"

const MAX_BODY_BYTES = 4096

function back(appUrl: URL, error: string): Response {
  const url = new URL("/login", appUrl)
  url.searchParams.set("lan-error", error)
  return NextResponse.redirect(url, 303)
}

/** Self-hosted LAN sign-in (lib/lan-signin.ts). 404 before any body parsing or database access unless fully enabled. */
export async function POST(request: Request): Promise<Response> {
  const status = lanSigninStatus()
  if (!status.enabled) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } })

  // The request must itself arrive on a private host.
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "").split(",")[0].trim()
  const hostname = host.replace(/:\d+$/, "")
  if (!isPrivateHost(hostname)) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } })
  // Login-CSRF defense. Compass serves Referrer-Policy: no-referrer site-wide, so browsers send `Origin: null` on same-site form POSTs;
  // Origin alone cannot tell that apart from a sandboxed or cross-site request. Sec-Fetch-Site is set by the browser and cannot be
  // forged by page script, so it vouches for a `null` Origin. See sameSiteRequest().
  if (!sameSiteRequest(request.headers.get("sec-fetch-site"), request.headers.get("origin"), host)) return back(status.appUrl, "denied")

  const client = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim() || "unknown"
  if (lanSigninRateLimited(client)) return back(status.appUrl, "rate")

  let raw = ""
  try {
    raw = await request.text()
  } catch {
    return back(status.appUrl, "invalid")
  }
  if (raw.length > MAX_BODY_BYTES) return back(status.appUrl, "invalid")
  const params = new URLSearchParams(raw)
  const email = (params.get("email") ?? "").trim().toLowerCase()

  // Same generic outcome whether the email is not allowlisted or the code is wrong.
  const codeOk = verifyLanSigninCode(params.get("code"))
  if (!codeOk || !status.emails.has(email)) {
    recordLanSigninFailure(client)
    return back(status.appUrl, "denied")
  }

  try {
    const session = await issueLanSigninSession(getPrisma(), email)
    const response = NextResponse.redirect(new URL(safeCallbackUrl(params.get("callbackUrl") ?? undefined), status.appUrl), 303)
    response.headers.set("Cache-Control", "no-store")
    response.cookies.set(lanSessionCookieName(status.secure), session.sessionToken, {
      httpOnly: true,
      secure: status.secure,
      sameSite: "lax",
      path: "/",
      expires: session.expiresAt,
    })
    return response
  } catch {
    return back(status.appUrl, "failed")
  }
}
