import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const prismaMock = vi.hoisted(() => ({
  user: { upsert: vi.fn(async ({ where }: { where: { email: string } }) => ({ id: "user-1", email: where.email })) },
  session: { create: vi.fn(async () => ({})) },
}))
const initialize = vi.hoisted(() => vi.fn())
vi.mock("@/lib/db", () => ({ default: initialize }))

import { POST } from "@/app/api/lan-signin/route"
import { isPublicPath } from "@/lib/route-access"
import {
  assertLanSigninConfigured,
  isLanSigninEnabled,
  LAN_CSRF_COOKIE,
  LAN_CSRF_FIELD,
  isPrivateHost,
  lanCsrfPairValid,
  lanSigninStatus,
  resetLanSigninRateLimit,
  sameSiteRequest,
  verifyLanSigninCode,
} from "@/lib/lan-signin"

const CODE = "correct-horse-battery-staple"
const base = {
  COMPASS_LAN_SIGNIN: "1",
  COMPASS_ENV: "production",
  COMPASS_LAN_SIGNIN_CODE: CODE,
  COMPASS_LAN_SIGNIN_EMAILS: "Rick@Example.com, other@example.com",
  NEXT_PUBLIC_APP_URL: "https://compass.lan",
}

function enable(extra: Record<string, string> = {}) {
  for (const [k, v] of Object.entries({ ...base, ...extra })) vi.stubEnv(k, v)
}

const TOKEN = "A".repeat(43)
const OTHER_TOKEN = "B".repeat(43)

/** Defaults to a well-formed double-submit pair (cookie + form field); pass `cookie: null` / `csrf: null` to drop either half. */
function request(
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  pair: { cookie?: string | null; csrf?: string | null } = {},
) {
  const cookie = pair.cookie === undefined ? TOKEN : pair.cookie
  const csrf = pair.csrf === undefined ? TOKEN : pair.csrf
  return new Request("https://compass.lan/api/lan-signin", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      host: "compass.lan",
      origin: "https://compass.lan",
      ...(cookie ? { cookie: `other=1; ${LAN_CSRF_COOKIE}=${cookie}` } : {}),
      ...headers,
    },
    body: new URLSearchParams({ ...fields, ...(csrf ? { [LAN_CSRF_FIELD]: csrf } : {}) }).toString(),
  })
}

beforeEach(() => {
  initialize.mockReset()
  initialize.mockReturnValue(prismaMock)
  prismaMock.user.upsert.mockClear()
  prismaMock.session.create.mockClear()
  resetLanSigninRateLimit()
})
afterEach(() => vi.unstubAllEnvs())

describe("lanSigninStatus (disabled paths)", () => {
  it("is off by default", () => {
    expect(isLanSigninEnabled({})).toBe(false)
    expect(lanSigninStatus({})).toMatchObject({ enabled: false, requested: false })
  })

  it.each(["true", "0", "yes", ""])("requires the exact opt-in value (%s)", (value) => {
    expect(isLanSigninEnabled({ ...base, COMPASS_LAN_SIGNIN: value })).toBe(false)
  })

  it.each(["VERCEL", "VERCEL_ENV", "VERCEL_URL", "PGHOST", "AWS_ROLE_ARN", "PREVIEW_AUTOMATION_ENABLED", "PREVIEW_DATABASE_MODE"])(
    "can never be enabled when %s is set",
    (name) => {
      expect(isLanSigninEnabled({ ...base, [name]: "1" })).toBe(false)
      expect(lanSigninStatus({ ...base, [name]: "production" })).toMatchObject({ enabled: false, requested: true })
    },
  )

  it("rejects a Vercel production deployment even with every other setting valid", () => {
    expect(isLanSigninEnabled({ ...base, VERCEL: "1", VERCEL_ENV: "production", COMPASS_ENV: "production" })).toBe(false)
  })

  it("requires an explicit COMPASS_ENV that is not preview", () => {
    expect(isLanSigninEnabled({ ...base, COMPASS_ENV: "" })).toBe(false)
    expect(isLanSigninEnabled({ ...base, COMPASS_ENV: "preview" })).toBe(false)
  })

  it("requires a long access code and an email allowlist", () => {
    expect(isLanSigninEnabled({ ...base, COMPASS_LAN_SIGNIN_CODE: "short" })).toBe(false)
    expect(isLanSigninEnabled({ ...base, COMPASS_LAN_SIGNIN_CODE: "" })).toBe(false)
    expect(isLanSigninEnabled({ ...base, COMPASS_LAN_SIGNIN_EMAILS: "" })).toBe(false)
    expect(isLanSigninEnabled({ ...base, COMPASS_LAN_SIGNIN_EMAILS: "not-an-email" })).toBe(false)
  })

  it.each(["https://compass.rbcodelabs.com", "https://example.vercel.app", "https://8.8.8.8", "not a url", "ftp://compass.lan", ""])(
    "requires a private app URL (%s)",
    (url) => {
      expect(isLanSigninEnabled({ ...base, NEXT_PUBLIC_APP_URL: url })).toBe(false)
    },
  )

  it("fails server start when requested but unsafe, and is silent when not requested", () => {
    expect(() => assertLanSigninConfigured({ ...base, VERCEL: "1" })).toThrow(/COMPASS_LAN_SIGNIN=1 refused/)
    expect(() => assertLanSigninConfigured({})).not.toThrow()
    expect(() => assertLanSigninConfigured(base)).not.toThrow()
  })
})

describe("lanSigninStatus (enabled path)", () => {
  it("is enabled with every gate satisfied and normalizes the allowlist", () => {
    const status = lanSigninStatus(base)
    expect(status.enabled).toBe(true)
    if (status.enabled) {
      expect(status.secure).toBe(true)
      expect([...status.emails].sort()).toEqual(["other@example.com", "rick@example.com"])
    }
  })

  it("allows an http LAN IP and marks cookies insecure", () => {
    const status = lanSigninStatus({ ...base, NEXT_PUBLIC_APP_URL: "http://192.168.68.247" })
    expect(status).toMatchObject({ enabled: true, secure: false })
  })

  it.each(["localhost", "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.68.247", "100.83.124.105", "compass", "compass.lan", "x.home.arpa", "box.taila7fd11.ts.net"])(
    "treats %s as private",
    (host) => expect(isPrivateHost(host)).toBe(true),
  )
  it.each(["8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.1.1", "300.1.1.1", "compass.com", "evil.local.example.com", "2001:db8::1", ""])(
    "treats %s as public",
    (host) => expect(isPrivateHost(host)).toBe(false),
  )

  it("checks the access code in constant-time form and fails closed", () => {
    expect(verifyLanSigninCode(CODE, base)).toBe(true)
    expect(verifyLanSigninCode("wrong", base)).toBe(false)
    expect(verifyLanSigninCode("", base)).toBe(false)
    expect(verifyLanSigninCode(undefined, base)).toBe(false)
    expect(verifyLanSigninCode("", { ...base, COMPASS_LAN_SIGNIN_CODE: "" })).toBe(false)
  })
})

describe("POST /api/lan-signin", () => {
  it("is a public path so the login form can reach it", () => {
    expect(isPublicPath("/api/lan-signin")).toBe(true)
    expect(isPublicPath("/api/lan-signin/extra")).toBe(false)
  })

  it("returns 404 before any database access when not enabled", async () => {
    const response = await POST(request({ email: "rick@example.com", code: CODE }))
    expect(response.status).toBe(404)
    expect(initialize).not.toHaveBeenCalled()
  })

  it("returns 404 on a Vercel deployment even when every other setting is valid", async () => {
    enable({ VERCEL: "1", VERCEL_ENV: "production" })
    const response = await POST(request({ email: "rick@example.com", code: CODE }))
    expect(response.status).toBe(404)
    expect(initialize).not.toHaveBeenCalled()
  })

  it("returns 404 when the request arrives on a public host", async () => {
    enable()
    const response = await POST(request({ email: "rick@example.com", code: CODE }, { host: "compass.example.com" }))
    expect(response.status).toBe(404)
    expect(initialize).not.toHaveBeenCalled()
  })

  it("signs in an allowlisted user with the right code and sets a secure Auth.js session cookie", async () => {
    enable()
    const response = await POST(request({ email: "Rick@Example.com", code: CODE, callbackUrl: "/acme/ws" }))
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("https://compass.lan/acme/ws")
    expect(prismaMock.user.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { email: "rick@example.com" } }))
    const cookie = response.headers.get("set-cookie") ?? ""
    expect(cookie).toMatch(/^__Secure-authjs\.session-token=lansignin_/)
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/Secure/i)
    expect(cookie).toMatch(/SameSite=lax/i)
    expect(prismaMock.session.create).toHaveBeenCalledTimes(1)
  })

  it("uses the non-secure cookie name on an http LAN URL", async () => {
    enable({ NEXT_PUBLIC_APP_URL: "http://192.168.68.247" })
    const response = await POST(request({ email: "rick@example.com", code: CODE }, { host: "192.168.68.247", origin: "http://192.168.68.247" }))
    const cookie = response.headers.get("set-cookie") ?? ""
    expect(cookie).toMatch(/^authjs\.session-token=lansignin_/)
    expect(cookie).not.toMatch(/Secure/i)
  })

  it("replaces an open-redirect callbackUrl with the default path", async () => {
    enable()
    const response = await POST(request({ email: "rick@example.com", code: CODE, callbackUrl: "//evil.com" }))
    expect(response.headers.get("location")).toBe("https://compass.lan/dashboard")
  })

  it("denies a wrong code without touching the database", async () => {
    enable()
    const response = await POST(request({ email: "rick@example.com", code: "wrong-wrong-wrong-wrong" }))
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=denied")
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(initialize).not.toHaveBeenCalled()
  })

  it("denies an email that is not allowlisted even with the right code", async () => {
    enable()
    const response = await POST(request({ email: "stranger@example.com", code: CODE }))
    expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=denied")
    expect(initialize).not.toHaveBeenCalled()
  })

  it("rejects a cross-origin POST", async () => {
    enable()
    const response = await POST(request({ email: "rick@example.com", code: CODE }, { origin: "https://evil.example" }))
    expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=denied")
    expect(initialize).not.toHaveBeenCalled()
  })

  it("rate limits after repeated failures, even for the right code", async () => {
    enable()
    for (let i = 0; i < 5; i++) await POST(request({ email: "rick@example.com", code: "bad-bad-bad-bad-bad-bad" }, { "x-forwarded-for": "10.0.0.9" }))
    const response = await POST(request({ email: "rick@example.com", code: CODE }, { "x-forwarded-for": "10.0.0.9" }))
    expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=rate")
    expect(initialize).not.toHaveBeenCalled()
    const other = await POST(request({ email: "rick@example.com", code: CODE }, { "x-forwarded-for": "10.0.0.10" }))
    expect(other.headers.get("set-cookie")).toMatch(/lansignin_/)
  })

  it("answers a database failure with a generic error and no cookie", async () => {
    enable()
    prismaMock.session.create.mockRejectedValueOnce(new Error("boom"))
    const response = await POST(request({ email: "rick@example.com", code: CODE }))
    expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=failed")
    expect(response.headers.get("set-cookie")).toBeNull()
  })
})

describe("CSRF check (Sec-Fetch-Site / Origin)", () => {
  const H = "compass.lan"
  it("accepts same-origin (with null, matching or no Origin) as an additional signal", () => {
    expect(sameSiteRequest("same-origin", "null", H)).toBe(true)
    expect(sameSiteRequest("same-origin", "https://compass.lan", H)).toBe(true)
    expect(sameSiteRequest("same-origin", null, H)).toBe(true)
  })
  it.each(["cross-site", "same-site", "none", "", "Same-Origin"])("rejects Sec-Fetch-Site=%j", (site) => {
    expect(sameSiteRequest(site, "https://compass.lan", H)).toBe(false)
    expect(sameSiteRequest(site, "null", H)).toBe(false)
  })
  it("rejects a real Origin that names a different host, whatever Sec-Fetch-Site says", () => {
    expect(sameSiteRequest("same-origin", "https://evil.example", H)).toBe(false)
    expect(sameSiteRequest("same-origin", "https://compass.lan:8443", H)).toBe(false)
    expect(sameSiteRequest("same-origin", "not a url", H)).toBe(false)
    expect(sameSiteRequest(null, "https://evil.example", H)).toBe(false)
  })
  it("the header check alone is not proof: it passes a bare null Origin, so the token must be what authorises", () => {
    expect(sameSiteRequest(null, "null", H)).toBe(true)
  })

  describe("double-submit token", () => {
    it("requires a well-formed, matching pair", () => {
      expect(lanCsrfPairValid(TOKEN, TOKEN)).toBe(true)
      expect(lanCsrfPairValid(TOKEN, OTHER_TOKEN)).toBe(false)
      expect(lanCsrfPairValid(null, TOKEN)).toBe(false)
      expect(lanCsrfPairValid(TOKEN, null)).toBe(false)
      expect(lanCsrfPairValid("", "")).toBe(false)
      expect(lanCsrfPairValid("short", "short")).toBe(false)
    })
  })

  describe("POST /api/lan-signin", () => {
    const browser = { "sec-fetch-site": "same-origin", origin: "null" }
    it("signs in a real browser form post (Origin null + same-origin)", async () => {
      enable()
      const response = await POST(request({ email: "rick@example.com", code: CODE }, browser))
      expect(response.headers.get("location")).toBe("https://compass.lan/dashboard")
      expect(response.headers.get("set-cookie")).toMatch(/lansignin_/)
    })
    it("rejects a cross-site POST even with the right credentials", async () => {
      enable()
      for (const headers of [
        { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
        { "sec-fetch-site": "cross-site", origin: "null" },
        { "sec-fetch-site": "same-site", origin: "https://compass.lan" },
      ]) {
        const response = await POST(request({ email: "rick@example.com", code: CODE }, headers))
        expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=denied")
        expect(response.headers.get("set-cookie")).toBeNull()
      }
      expect(initialize).not.toHaveBeenCalled()
    })
    const creds = { email: "rick@example.com", code: CODE }
    const denied = "https://compass.lan/login?lan-error=denied"
    const plainHttpBrowser = { origin: "null" } // no Sec-Fetch-* on a plain-HTTP LAN origin, Origin null under no-referrer
    it("signs in the plain-HTTP browser profile (no Sec-Fetch headers, Origin null) with a matching pair", async () => {
      enable()
      const response = await POST(request(creds, plainHttpBrowser))
      expect(response.headers.get("location")).toBe("https://compass.lan/dashboard")
      expect(response.headers.get("set-cookie")).toMatch(/lansignin_/)
    })
    it("signs in with a matching pair and no Origin at all", async () => {
      enable()
      const req = request(creds)
      req.headers.delete("origin")
      expect((await POST(req)).headers.get("set-cookie")).toMatch(/lansignin_/)
    })
    it("rejects a missing CSRF cookie, even with the right credentials and browser headers", async () => {
      enable()
      for (const headers of [plainHttpBrowser, browser, {}]) {
        const response = await POST(request(creds, headers, { cookie: null }))
        expect(response.headers.get("location")).toBe(denied)
        expect(response.headers.get("set-cookie")).toBeNull()
      }
      expect(initialize).not.toHaveBeenCalled()
    })
    it("rejects a missing CSRF form field", async () => {
      enable()
      const response = await POST(request(creds, plainHttpBrowser, { csrf: null }))
      expect(response.headers.get("location")).toBe(denied)
      expect(initialize).not.toHaveBeenCalled()
    })
    it("rejects a form field that does not match the cookie", async () => {
      enable()
      const response = await POST(request(creds, plainHttpBrowser, { csrf: OTHER_TOKEN }))
      expect(response.headers.get("location")).toBe(denied)
      expect(response.headers.get("set-cookie")).toBeNull()
      expect(initialize).not.toHaveBeenCalled()
    })
    it("rejects a malformed token pair even when both halves are equal", async () => {
      enable()
      const response = await POST(request(creds, plainHttpBrowser, { cookie: "x", csrf: "x" }))
      expect(response.headers.get("location")).toBe(denied)
    })
    it("rejects a cross-site POST without the cookie (the attacker cannot read or set the victim's token)", async () => {
      enable()
      const attempts: Record<string, string>[] = [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }]
      for (const headers of attempts) {
        const response = await POST(request(creds, headers, { cookie: null }))
        expect(response.headers.get("location")).toBe(denied)
        expect(response.headers.get("set-cookie")).toBeNull()
      }
      expect(initialize).not.toHaveBeenCalled()
    })
    it("does not count a missing-token post toward the lockout", async () => {
      enable()
      for (let i = 0; i < 6; i++) await POST(request(creds, { "x-forwarded-for": "10.0.0.8" }, { cookie: null }))
      const response = await POST(request(creds, { "x-forwarded-for": "10.0.0.8" }))
      expect(response.headers.get("set-cookie")).toMatch(/lansignin_/)
    })
    it("rejects a spoofed same-origin value when the Origin names a mismatched Host", async () => {
      enable()
      const response = await POST(request({ email: "rick@example.com", code: CODE }, { "sec-fetch-site": "same-origin", origin: "https://evil.example" }))
      expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=denied")
      expect(response.headers.get("set-cookie")).toBeNull()
      expect(initialize).not.toHaveBeenCalled()
    })
    it("still 404s a same-origin request that arrives on a public Host", async () => {
      enable()
      const response = await POST(request({ email: "rick@example.com", code: CODE }, { host: "compass.example.com", ...browser }))
      expect(response.status).toBe(404)
    })
    it("lockout still applies to browser posts", async () => {
      enable()
      for (let i = 0; i < 5; i++) await POST(request({ email: "rick@example.com", code: "bad-bad-bad-bad-bad-bad" }, { ...browser, "x-forwarded-for": "10.0.0.7" }))
      const response = await POST(request({ email: "rick@example.com", code: CODE }, { ...browser, "x-forwarded-for": "10.0.0.7" }))
      expect(response.headers.get("location")).toBe("https://compass.lan/login?lan-error=rate")
    })
  })
})
