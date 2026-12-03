import { NextResponse } from "next/server"
import getPrisma from "@/lib/db"
import {
  LAN_CSRF_COOKIE,
  LAN_CSRF_FIELD,
  isPrivateHost,
  issueLanSigninSession,
  lanCsrfPairValid,
  lanSessionCookieName,
  lanSigninRateLimited,
  lanSigninStatus,
  readCookie,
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
  // Login-CSRF defense, in two layers. (1) Fetch metadata / Origin, where the browser sends them: Sec-Fetch-Site must be same-origin
  // and a real Origin must match the Host. (2) The double-submit token below, which is what actually authorises the request:
  // browsers omit Sec-Fetch-* on plain-HTTP LAN origins and Compass's no-referrer policy turns Origin into `null`, so headers
  // alone are never accepted as proof.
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
  if (!lanCsrfPairValid(readCookie(request.headers.get("cookie"), LAN_CSRF_COOKIE), params.get(LAN_CSRF_FIELD))) return back(status.appUrl, "denied")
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
