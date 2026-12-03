import { describe, expect, it, vi } from "vitest"

vi.mock("@/auth", () => ({ auth: vi.fn(() => Promise.resolve(null)) }))
vi.mock("@/lib/permissions", () => {
  class PermissionError extends Error {}
  return {
    PermissionError,
    isPermissionError: (err: unknown) => err instanceof PermissionError,
    resolveOrgAdmin: vi.fn(async () => {
      throw new PermissionError("Unauthorized")
    }),
  }
})

import { isSameSiteCookieWrite, refuseSameSiteWrite } from "@/lib/same-site-write-guard"
import { POST as importPost } from "@/app/api/workspace-import/[orgSlug]/route"
import { POST as preparePost } from "@/app/api/workspace-import/[orgSlug]/prepare/route"

const ctx = { params: Promise.resolve({ orgSlug: "acme" }) }
const req = (method: string, headers: Record<string, string>) => new Request("http://localhost/api/workspace-import/acme", { method, headers, body: method === "GET" ? undefined : "{}" })

describe("same-site write guard helper", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("refuses a same-site %s that carries a cookie", (method) => {
    expect(isSameSiteCookieWrite(method, new Headers({ "sec-fetch-site": "same-site", cookie: "a=b" }))).toBe(true)
  })
  it.each([
    ["same-origin", { "sec-fetch-site": "same-origin", cookie: "a=b" }],
    ["cross-site", { "sec-fetch-site": "cross-site", cookie: "a=b" }],
    ["none", { "sec-fetch-site": "none", cookie: "a=b" }],
    ["no Sec-Fetch-Site", { cookie: "a=b" }],
    ["same-site without a cookie", { "sec-fetch-site": "same-site" }],
  ])("lets through %s", (_label, headers) => {
    expect(isSameSiteCookieWrite("POST", new Headers(headers))).toBe(false)
  })
  it("never refuses reads", () => {
    expect(isSameSiteCookieWrite("GET", new Headers({ "sec-fetch-site": "same-site", cookie: "a=b" }))).toBe(false)
  })
})

describe.each([
  ["/api/workspace-import/[orgSlug]", importPost],
  ["/api/workspace-import/[orgSlug]/prepare", preparePost],
])("%s", (_name, post) => {
  it("answers 403 to a same-site cross-origin write with a cookie", async () => {
    const res = await post(req("POST", { "sec-fetch-site": "same-site", cookie: "authjs.session-token=x" }), ctx)
    expect(res.status).toBe(403)
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    expect(await res.text()).toBe("Forbidden")
  })
  it("lets a same-origin write reach the route's own auth (401 here)", async () => {
    expect((await post(req("POST", { "sec-fetch-site": "same-origin", cookie: "authjs.session-token=x" }), ctx)).status).toBe(401)
  })
  it("leaves a cookieless same-site write to the route's own auth", async () => {
    expect((await post(req("POST", { "sec-fetch-site": "same-site" }), ctx)).status).toBe(401)
  })
  it("leaves a request with no Sec-Fetch-Site (CLI, curl) to the route's own auth", async () => {
    expect((await post(req("POST", {}), ctx)).status).toBe(401)
  })
})

describe("refuseSameSiteWrite", () => {
  it("returns null when the request is allowed", () => {
    expect(refuseSameSiteWrite(req("POST", { "sec-fetch-site": "same-origin", cookie: "a=b" }))).toBeNull()
  })
})
