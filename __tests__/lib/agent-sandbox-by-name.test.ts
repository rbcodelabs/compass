/**
 * getSandboxByName() hands a caller that holds only a sandbox name the active provider's handle, and the Vercel adapter
 * leaves the optional runChannel() seam out (its sandboxes cannot host a run server), so callers keep the HTTP-callback model.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const sdk = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock("@vercel/sandbox", () => ({
  APIError: class extends Error {},
  Sandbox: { get: sdk.get, create: vi.fn() },
  Snapshot: { get: vi.fn() },
}))

import { getSandboxByName } from "@/lib/agent-sandbox"

beforeEach(() => {
  vi.clearAllMocks()
  sdk.get.mockResolvedValue({ name: "sbx-1", status: "running", tags: {}, currentSession: () => ({}) })
})

describe("getSandboxByName", () => {
  it("looks the sandbox up by name and returns a provider-neutral handle", async () => {
    const handle = await getSandboxByName("sbx-1")
    expect(sdk.get).toHaveBeenCalledWith(expect.objectContaining({ name: "sbx-1" }))
    expect(handle.name).toBe("sbx-1")
  })

  it("passes resume: false through so a stopped sandbox is not started", async () => {
    await getSandboxByName("sbx-1", { resume: false })
    expect(sdk.get).toHaveBeenCalledWith(expect.objectContaining({ name: "sbx-1", resume: false }))
  })

  it("the Vercel handle has no runChannel seam", async () => {
    const handle = await getSandboxByName("sbx-1")
    expect(handle.runChannel).toBeUndefined()
  })
})
