import { NextRequest } from "next/server"
import { describe, expect, it, vi } from "vitest"

// auth(fn) hands back fn, so `proxy` is the bare handler and each test sets req.auth itself.
vi.mock("@/auth", () => ({
  auth: vi.fn((fn?: unknown) => (typeof fn === "function" ? fn : Promise.resolve(null))),
}))

import { proxy } from "@/proxy"

type Handler = (req: NextRequest & { auth?: unknown }) => Response | undefined | Promise<Response | undefined>

function call(method: string, site: string | null, opts: { loggedIn?: boolean; pathname?: string; cookie?: boolean } = {}) {
  const { loggedIn = true, pathname = "/api/anything", cookie = true } = opts
  const base = new NextRequest(new URL(pathname, "http://localhost"), {
    method,
    headers: { ...(site === null ? {} : { "sec-fetch-site": site }), ...(cookie ? { cookie: "authjs.session-token=x" } : {}) },
  })
  const req = Object.assign(base, { auth: loggedIn ? { user: { id: "u1" } } : undefined })
  return (proxy as unknown as Handler)(req)
}

describe("proxy: browser writes marked same-site", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("refuses %s with a valid session", async (method) => {
    const res = await call(method, "same-site")
    expect(res?.status).toBe(403)
    expect(res?.headers.get("cache-control")).toBe("private, no-store")
  })

  it("refuses a same-site write on a public path and when signed out (the guard runs before the auth redirect)", async () => {
    expect((await call("POST", "same-site", { pathname: "/login", loggedIn: false }))?.status).toBe(403)
    expect((await call("POST", "same-site", { loggedIn: false }))?.status).toBe(403)
  })

  it.each(["/api/embed/comments", "/api/oauth/token", "/api/oauth/register", "/api/mcp", "/api/v1/tasks"])(
    "lets a cookieless same-site write through to the bearer-authenticated route %s",
    async (pathname) => {
      expect((await call("POST", "same-site", { pathname, loggedIn: false, cookie: false }))?.status).not.toBe(403)
    },
  )

  it.each([
    ["a same-origin write", "POST", "same-origin"],
    ["a write from a client that sends no Sec-Fetch-Site (MCP, curl, cron)", "POST", null],
    ["a user-initiated write (Sec-Fetch-Site: none)", "POST", "none"],
    ["a cross-site write (never gets a Lax cookie; left to route-level checks)", "POST", "cross-site"],
    ["a same-site read", "GET", "same-site"],
    ["a same-site HEAD", "HEAD", "same-site"],
  ])("lets through %s", async (_label, method, site) => {
    // A signed-in pass-through returns undefined; the point is that it is not the guard's 403.
    expect((await call(method, site))?.status).not.toBe(403)
  })
})
