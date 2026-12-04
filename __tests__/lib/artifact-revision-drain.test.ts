import { describe, expect, it, vi } from "vitest"
import { artifactRevisionConversationId } from "@/lib/artifact-revision-conversation"
import { buildRevisionQueuePrompt, drainArtifactRevisionQueue } from "@/lib/artifact-revision-drain"

const run = { id: "r1", conversationId: artifactRevisionConversationId("w1", "a1"), workspaceId: "w1", userId: "u1", agentId: "ag1" }
const at = new Date("2026-11-20T10:00:00Z")

function fakePrisma(opts: { targetType?: string; messages?: { content: string; authorName: string | null }[]; agentMode?: string }) {
  return {
    agentConversation: { findUnique: vi.fn().mockResolvedValue({ targetType: opts.targetType ?? "ARTIFACT", targetId: "a1", agentMode: opts.agentMode ?? "MENTION_ONLY" }) },
    agentRun: { findUnique: vi.fn().mockResolvedValue({ createdAt: at }) },
    agentMessage: { findMany: vi.fn().mockResolvedValue(opts.messages ?? []) },
  } as never
}

describe("drainArtifactRevisionQueue", () => {
  it("starts one run covering every mentioned message that arrived during the run", async () => {
    const start = vi.fn().mockResolvedValue({ status: "started" })
    const prisma = fakePrisma({ messages: [
      { content: "@agent make the table denser", authorName: "Dana" },
      { content: "just chatting", authorName: "Priya" },
      { content: "@agent more whitespace around the CTA", authorName: "Marcus" },
    ] })
    const result = await drainArtifactRevisionQueue(prisma, run, start)
    expect(result).toEqual({ started: true, pending: 2 })
    expect(start).toHaveBeenCalledTimes(1)
    const message = start.mock.calls[0]![0].message as string
    expect(message).toContain("1. Dana:")
    expect(message).toContain("2. Marcus:")
    expect(message).not.toContain("chatting")
    expect(start.mock.calls[0]![0].preferredAgentId).toBe("ag1")
  })
  it("does nothing when nothing is pending", async () => {
    const start = vi.fn()
    expect(await drainArtifactRevisionQueue(fakePrisma({}), run, start)).toEqual({ started: false, pending: 0 })
    expect(start).not.toHaveBeenCalled()
  })
  it("ignores conversations that are not an artifact's revision conversation", async () => {
    const start = vi.fn()
    expect(await drainArtifactRevisionQueue(fakePrisma({ targetType: "TASK" }), run, start)).toEqual({ started: false, pending: 0 })
    expect(await drainArtifactRevisionQueue(fakePrisma({ messages: [{ content: "@agent x", authorName: "D" }] }), { ...run, conversationId: "other" }, start)).toEqual({ started: false, pending: 0 })
    expect(start).not.toHaveBeenCalled()
  })
  it("pluralizes the prompt", () => {
    expect(buildRevisionQueuePrompt([{ author: "A", text: "x" }])).toContain("1 piece of feedback")
  })
  it("forwards run.model as preferredModel so continuations keep per-chat model/harness", async () => {
    const start = vi.fn().mockResolvedValue({ status: "started" })
    const prisma = fakePrisma({ messages: [{ content: "@agent tighten spacing", authorName: "Rick" }] })
    await drainArtifactRevisionQueue(prisma, { ...run, model: "claude-sonnet-5" }, start)
    expect(start.mock.calls[0]![0]).toMatchObject({ preferredAgentId: "ag1", preferredModel: "claude-sonnet-5" })
  })
})
