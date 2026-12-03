/** HTTP mapping for the live preview route: off by default, 404 for strangers, hidden for a sandbox that cannot expose a port, only listening ports are minted. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mockAuth = vi.fn()
vi.mock("@/auth", () => ({ auth: () => mockAuth() }))
const mockFindFirst = vi.fn()
vi.mock("@/lib/db", () => ({ default: () => ({ agentConversation: { findFirst: (...a: unknown[]) => mockFindFirst(...a) } }) }))
const mockGetByName = vi.fn()
const notFound = new Error("not found")
vi.mock("@/lib/sandbox-provider-select", () => ({ getSandboxProvider: () => ({ getByName: mockGetByName, isNotFound: (e: unknown) => e === notFound }) }))

import { GET, POST } from "@/app/api/agent/conversations/[conversationId]/preview/route"
import { openPreviewTicket } from "@/lib/preview-ticket"

const WS = "0b6f3c9e-6a1d-4c1e-9d3a-2f0c8e7b5a41"
const CONV = "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b312"
const SECRET = "k".repeat(40)
const ctx = { params: Promise.resolve({ conversationId: CONV }) }
const url = `http://test/api/agent/conversations/${CONV}/preview?workspaceId=${WS}`
const post = (body: unknown) => POST(new Request(url, { method: "POST", body: JSON.stringify(body) }), ctx)

const ENV = { LIVE_PREVIEW_ENABLED: "1", PREVIEW_DOMAIN: "preview.example.net", PREVIEW_TICKET_SECRET: SECRET, NEXT_PUBLIC_APP_URL: "https://compass.example.com" }
const setEnv = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v) }

const sandbox = (opts: { tunnel?: boolean; status?: string; listening?: number[] } = {}) => ({
  name: "s",
  status: opts.status ?? "running",
  ...(opts.tunnel === false ? {} : { exposePort: vi.fn() }),
  runCommand: vi.fn(async () => ({
    logs: async function* () { yield { stream: "stdout", data: (opts.listening ?? [3000]).map((p) => `LISTEN 0 1 0.0.0.0:${p} 0.0.0.0:*`).join("\n") } },
    wait: async () => ({ exitCode: 0 }),
  })),
})

beforeEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  for (const k of Object.keys(ENV)) vi.stubEnv(k, "")
  mockAuth.mockResolvedValue({ user: { id: "user-1" } })
  mockFindFirst.mockResolvedValue({ userId: "user-1", visibility: "PRIVATE", archivedAt: null })
})
afterEach(() => vi.unstubAllEnvs())

describe("flag off (the default)", () => {
  it("GET says disabled without touching auth, the database or a sandbox; POST is 404", async () => {
    const res = await GET(new Request(url), ctx)
    expect(await res.json()).toEqual({ enabled: false })
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockGetByName).not.toHaveBeenCalled()
    expect((await post({ port: 3000 })).status).toBe(404)
    expect(mockGetByName).not.toHaveBeenCalled()
  })
  it("stays off when the domain and secret are set but the flag is not", async () => {
    setEnv({ ...ENV, LIVE_PREVIEW_ENABLED: "" })
    expect(await (await GET(new Request(url), ctx)).json()).toEqual({ enabled: false })
  })
})

describe("flag on", () => {
  beforeEach(() => setEnv(ENV))

  it("401 without a session, 400 without a workspace, 404 for a conversation the viewer cannot see", async () => {
    mockAuth.mockResolvedValue(null)
    expect((await GET(new Request(url), ctx)).status).toBe(401)
    mockAuth.mockResolvedValue({ user: { id: "user-1" } })
    expect((await GET(new Request(`http://test/x?workspaceId=`), ctx)).status).toBe(400)
    mockFindFirst.mockResolvedValue(null)
    expect((await GET(new Request(url), ctx)).status).toBe(404)
    expect((await post({ port: 3000 })).status).toBe(404)
    expect(mockGetByName).not.toHaveBeenCalled()
  })

  it("lists the listening ports of a running sandbox that can expose a port, and never wakes it", async () => {
    mockGetByName.mockResolvedValue(sandbox({ listening: [3000, 8080, 5173] }))
    const body = await (await GET(new Request(url), ctx)).json()
    expect(body).toEqual({ enabled: true, sandbox: { class: "developer", running: true }, ports: [3000, 5173] })
    expect(mockGetByName).toHaveBeenCalledWith(expect.any(String), { resume: false })
  })

  it("reads a sandbox without exposePort as no sandbox at all (the pane stays hidden)", async () => {
    mockGetByName.mockResolvedValue(sandbox({ tunnel: false }))
    expect(await (await GET(new Request(url), ctx)).json()).toEqual({ enabled: true, sandbox: null, ports: [] })
    const res = await post({ port: 3000 })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/no sandbox/i) })
  })

  it("reports a stopped sandbox with no ports and refuses to mint for it", async () => {
    mockGetByName.mockResolvedValue(sandbox({ status: "stopped" }))
    expect(await (await GET(new Request(url), ctx)).json()).toEqual({ enabled: true, sandbox: { class: "developer", running: false }, ports: [] })
    expect((await post({ port: 3000 })).status).toBe(409)
  })

  it("mints a link whose ticket names this conversation, class and port", async () => {
    mockGetByName.mockResolvedValue(sandbox({ listening: [3000] }))
    const res = await post({ port: 3000 })
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    const link = (await res.json()) as { url: string; expiresAt: number }
    const label = new URL(link.url).hostname.split(".")[0]!
    expect(openPreviewTicket(label, SECRET)).toMatchObject({ ok: true, ticket: { conversationId: CONV, developer: true, port: 3000 } })
  })

  it("will not mint for a port nothing listens on, or for the sandbox's own services", async () => {
    mockGetByName.mockResolvedValue(sandbox({ listening: [3000, 8080] }))
    expect((await post({ port: 4000 })).status).toBe(409)
    expect((await post({ port: 8080 })).status).toBe(409)
  })

  it("rejects a body that is not a port in 1024-65535", async () => {
    mockGetByName.mockResolvedValue(sandbox())
    for (const body of [{}, { port: 80 }, { port: 70000 }, { port: "3000" }, { wake: true }]) expect((await post(body)).status).toBe(400)
    expect((await POST(new Request(url, { method: "POST", body: "nope" }), ctx)).status).toBe(400)
  })

  it("does not mint when the preview domain shares a site with Compass", async () => {
    setEnv({ PREVIEW_DOMAIN: "preview.example.com" })
    mockGetByName.mockResolvedValue(sandbox())
    expect((await post({ port: 3000 })).status).toBe(404)
  })
})
