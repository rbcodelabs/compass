import { describe, expect, it, vi } from "vitest"
import { livePreviewConfig, livePreviewConfigStatus, livePreviewEnabled, PREVIEW_LINK_SECONDS } from "@/lib/live-preview-config"
import { findConversationSandbox, listListeningPorts, livePreviewUrl, parseListeningPorts, sandboxCanPreview } from "@/lib/live-preview"
import { openPreviewTicket } from "@/lib/preview-ticket"
import { agentConversationSandboxName } from "@/lib/agent-runs"
import type { SandboxHandle, SandboxProvider } from "@/lib/sandbox-provider"

const SECRET = "k".repeat(40)
const ID = "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b312"
const ON = { LIVE_PREVIEW_ENABLED: "1", PREVIEW_DOMAIN: "Preview.Example.NET", PREVIEW_TICKET_SECRET: SECRET, NEXT_PUBLIC_APP_URL: "https://compass.example.com" } as unknown as NodeJS.ProcessEnv

describe("config: off by default, fail closed", () => {
  it("is null with nothing set, and when only the domain and secret are set (no flag)", () => {
    expect(livePreviewConfig({} as unknown as NodeJS.ProcessEnv)).toBeNull()
    expect(livePreviewConfig({ ...ON, LIVE_PREVIEW_ENABLED: undefined })).toBeNull()
    expect(livePreviewConfigStatus({ ...ON, LIVE_PREVIEW_ENABLED: undefined })).toEqual({ ok: false, reason: "disabled" })
  })
  it("only the exact value 1 turns it on", () => {
    for (const v of ["0", "true", "yes", "on", ""]) expect(livePreviewEnabled({ LIVE_PREVIEW_ENABLED: v } as unknown as NodeJS.ProcessEnv)).toBe(false)
    expect(livePreviewEnabled({ LIVE_PREVIEW_ENABLED: " 1 " } as unknown as NodeJS.ProcessEnv)).toBe(true)
  })
  it("needs a domain and a secret", () => {
    expect(livePreviewConfigStatus({ ...ON, PREVIEW_DOMAIN: undefined })).toEqual({ ok: false, reason: "not_configured" })
    expect(livePreviewConfigStatus({ ...ON, PREVIEW_TICKET_SECRET: " " })).toEqual({ ok: false, reason: "not_configured" })
  })
  it("rejects a malformed domain and a short secret", () => {
    expect(livePreviewConfigStatus({ ...ON, PREVIEW_DOMAIN: "https://preview.example.net" })).toEqual({ ok: false, reason: "invalid_domain" })
    expect(livePreviewConfigStatus({ ...ON, PREVIEW_TICKET_SECRET: "k".repeat(31) })).toEqual({ ok: false, reason: "weak_secret" })
    expect(livePreviewConfigStatus({ ...ON, PREVIEW_TICKET_SECRET: "k".repeat(32) }).ok).toBe(true)
  })
  it("refuses a preview domain on the same site as Compass, or when Compass's host is unknown, unless explicitly allowed", () => {
    const same = { ...ON, PREVIEW_DOMAIN: "preview.example.com" }
    expect(livePreviewConfigStatus(same)).toEqual({ ok: false, reason: "same_site" })
    expect(livePreviewConfigStatus({ ...ON, NEXT_PUBLIC_APP_URL: undefined })).toEqual({ ok: false, reason: "same_site" })
    expect(livePreviewConfigStatus({ ...same, LIVE_PREVIEW_ALLOW_SAME_SITE: "1" }).ok).toBe(true)
    expect(livePreviewConfigStatus({ ...same, LIVE_PREVIEW_ALLOW_SAME_SITE: "true" })).toEqual({ ok: false, reason: "same_site" })
  })
  it("lowercases the domain, and a localhost domain works against a localhost app", () => {
    expect(livePreviewConfig(ON)).toEqual({ domain: "preview.example.net", secret: SECRET })
    expect(livePreviewConfig({ ...ON, PREVIEW_DOMAIN: "x.localhost:3012", NEXT_PUBLIC_APP_URL: "http://localhost:3000" })).toEqual({ domain: "x.localhost:3012", secret: SECRET })
  })
})

describe("parseListeningPorts", () => {
  const ss = [
    "LISTEN 0 511 0.0.0.0:3000 0.0.0.0:*",
    "LISTEN 0 511 [::]:3000 [::]:*",
    "LISTEN 0 128 127.0.0.1:5173 0.0.0.0:*",
    "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
    "LISTEN 0 128 127.0.0.1:8080 0.0.0.0:*",
    "LISTEN 0 128 127.0.0.1:9090 0.0.0.0:*",
    "LISTEN 0 128 127.0.0.1:3128 0.0.0.0:*",
    "LISTEN 0 128 127.0.0.1:1023 0.0.0.0:*",
    "ESTAB 0 0 127.0.0.1:4000 127.0.0.1:5555",
    "garbage",
  ].join("\n")
  it("keeps unprivileged app ports once, sorted, and drops the sandbox's own services and non-listeners", () => {
    expect(parseListeningPorts(ss)).toEqual([3000, 5173])
  })
})

describe("listListeningPorts", () => {
  const handle = (lines: Array<{ stream: string; data: string }>, fail = false) =>
    ({
      runCommand: vi.fn(async () => {
        if (fail) throw new Error("boom")
        return { logs: async function* () { for (const l of lines) yield l }, wait: async () => ({ exitCode: 0 }) }
      }),
    }) as unknown as SandboxHandle
  it("reads stdout only", async () => {
    expect(await listListeningPorts(handle([{ stream: "stdout", data: "LISTEN 0 1 0.0.0.0:3000 0.0.0.0:*\n" }, { stream: "stderr", data: "LISTEN 0 1 0.0.0.0:4000 0.0.0.0:*\n" }]))).toEqual([3000])
  })
  it("is empty on any failure", async () => {
    expect(await listListeningPorts(handle([], true))).toEqual([])
  })
})

describe("findConversationSandbox", () => {
  const notFound = new Error("nf")
  const sandbox = (status: string) => ({ name: "x", status }) as unknown as SandboxHandle
  const provider = (impl: (name: string) => SandboxHandle) =>
    ({ getByName: vi.fn(async (name: string) => impl(name)), isNotFound: (e: unknown) => e === notFound }) as unknown as SandboxProvider & { getByName: ReturnType<typeof vi.fn> }

  it("looks for the developer-class sandbox first and never resumes", async () => {
    const p = provider(() => sandbox("running"))
    expect(await findConversationSandbox(p, ID)).toMatchObject({ developer: true, running: true })
    expect(p.getByName).toHaveBeenCalledTimes(1)
    expect(p.getByName).toHaveBeenCalledWith(agentConversationSandboxName(ID, { developer: true }), { resume: false })
  })
  it("falls back to the standard class and reports a stopped sandbox as not running", async () => {
    const p = provider((name) => {
      if (name.includes("-dev-")) throw notFound
      return sandbox("stopped")
    })
    expect(await findConversationSandbox(p, ID)).toMatchObject({ developer: false, running: false })
    expect(p.getByName).toHaveBeenLastCalledWith(agentConversationSandboxName(ID, { developer: false }), { resume: false })
  })
  it("is null when neither exists, and rethrows anything that is not a not-found", async () => {
    expect(await findConversationSandbox(provider(() => { throw notFound }), ID)).toBeNull()
    await expect(findConversationSandbox(provider(() => { throw new Error("network") }), ID)).rejects.toThrow("network")
  })
})

describe("sandboxCanPreview (the capability check)", () => {
  it("is true only for a handle that implements exposePort", () => {
    expect(sandboxCanPreview({ exposePort: async () => ({}) } as unknown as SandboxHandle)).toBe(true)
    expect(sandboxCanPreview({} as SandboxHandle)).toBe(false)
  })
})

describe("livePreviewUrl", () => {
  const config = { domain: "preview.example.net", secret: SECRET }
  it("mints an https URL whose label opens to this conversation, class, port and the expiry it reports", () => {
    const now = 1_800_000_000_000
    const link = livePreviewUrl(config, { conversationId: ID, developer: false, port: 3000 }, now)!
    const host = new URL(link.url).hostname
    expect(link.url.startsWith("https://")).toBe(true)
    expect(host.endsWith(".preview.example.net")).toBe(true)
    expect(link.expiresAt).toBe(now + PREVIEW_LINK_SECONDS * 1000)
    expect(openPreviewTicket(host.split(".")[0]!, SECRET, now)).toEqual({ ok: true, ticket: { conversationId: ID, developer: false, port: 3000, expiresAt: link.expiresAt / 1000 } })
  })
  it("uses plain http on a localhost domain, and returns null for an unmintable port", () => {
    expect(livePreviewUrl({ domain: "x.localhost:3012", secret: SECRET }, { conversationId: ID, developer: true, port: 3000 })!.url).toMatch(/^http:\/\/[a-z2-7]{53}\.x\.localhost:3012\/$/)
    expect(livePreviewUrl(config, { conversationId: ID, developer: true, port: 80 })).toBeNull()
  })
})
