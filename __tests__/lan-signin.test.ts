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
  isPrivateHost,
  lanSigninStatus,
  resetLanSigninRateLimit,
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

function request(fields: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request("https://compass.lan/api/lan-signin", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", host: "compass.lan", ...headers },
    body: new URLSearchParams(fields).toString(),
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
    const response = await POST(request({ email: "rick@example.com", code: CODE }, { host: "192.168.68.247" }))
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
