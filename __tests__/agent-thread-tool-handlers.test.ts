/**
 * Unit tests for the read-only agent-thread MCP tools (list_agent_threads, read_agent_thread).
 * They pin the access boundary: scoped by the acting user, workspace membership in the where clause,
 * interview conversations excluded, and "no access" indistinguishable from "does not exist".
 */

import { describe, it, expect, vi, beforeEach } from "vitest"

const actor = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock("@/lib/mcp-authz", () => ({ getMcpActor: actor.get }))

const mockPrisma = {
  agentConversation: { findMany: vi.fn(), findFirst: vi.fn() },
  agentMessage: { findMany: vi.fn() },
  entityLink: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
  agentRun: { findMany: vi.fn() },
}
vi.mock("@/lib/db", () => ({ default: () => mockPrisma }))

import { listAgentThreads, readAgentThread } from "@/lib/agent-thread-tool-handlers"

const WS = "11111111-1111-4111-8111-111111111111"
const USER = "22222222-2222-4222-8222-222222222222"
const OTHER = "33333333-3333-4333-8333-333333333333"
const THREAD = "44444444-4444-4444-8444-444444444444"

const when = new Date("2026-11-03T12:00:00.000Z")

beforeEach(() => {
  vi.resetAllMocks()
  actor.get.mockReturnValue({ userId: USER, purpose: "AGENT_TURN" })
  mockPrisma.entityLink.findMany.mockResolvedValue([])
  mockPrisma.entityLink.findFirst.mockResolvedValue(null)
  mockPrisma.agentRun.findMany.mockResolvedValue([])
})

describe("list_agent_threads", () => {
  it("scopes the query to the acting user, the workspace and non-interview threads", async () => {
    mockPrisma.agentConversation.findMany.mockResolvedValue([])
    await listAgentThreads({ workspaceId: WS })
    const args = mockPrisma.agentConversation.findMany.mock.calls[0][0]
    expect(args.where.workspaceId).toBe(WS)
    expect(args.where.workspace).toEqual({ members: { some: { userId: USER } } })
    expect(args.where.interviewProcessingJson).toBeNull()
    expect(JSON.stringify(args.where.OR)).toContain(USER)
  })

  it("labels owner and participant threads and pages with a cursor", async () => {
    mockPrisma.agentConversation.findMany.mockResolvedValue([
      { id: THREAD, title: "Mine", userId: USER, createdAt: when, updatedAt: when },
      { id: "a", title: null, userId: OTHER, createdAt: when, updatedAt: when },
      { id: "b", title: "Extra", userId: OTHER, createdAt: when, updatedAt: when },
    ])
    const result = await listAgentThreads({ workspaceId: WS, limit: 2 })
    const data = result.structuredContent.data as { items: { role: string; title: string }[]; nextCursor: string | null }
    expect(data.items.map(i => i.role)).toEqual(["OWNER", "PARTICIPANT"])
    expect(data.items[1].title).toBe("Untitled thread")
    expect(data.nextCursor).toBe("2")
    expect(mockPrisma.agentConversation.findMany.mock.calls[0][0].take).toBe(3)
  })

  it("refuses the service key, which has no user to scope by", async () => {
    actor.get.mockReturnValue({ userId: null, purpose: "SERVICE" })
    const result = await listAgentThreads({ workspaceId: WS })
    expect(result.structuredContent.ok).toBe(false)
    expect(mockPrisma.agentConversation.findMany).not.toHaveBeenCalled()
  })
})

describe("read_agent_thread", () => {
  it("reports a thread the caller cannot see exactly like a missing one", async () => {
    mockPrisma.agentConversation.findFirst.mockResolvedValue(null)
    const result = await readAgentThread({ workspaceId: WS, threadId: THREAD })
    expect(result.structuredContent.ok).toBe(false)
    expect(result.structuredContent.message).toBe('Thread "' + THREAD + '" not found or access denied.')
    expect(mockPrisma.agentMessage.findMany).not.toHaveBeenCalled()
  })

  it("rejects a malformed id before touching the database", async () => {
    const result = await readAgentThread({ workspaceId: WS, threadId: "not-a-uuid" })
    expect(result.structuredContent.ok).toBe(false)
    expect(mockPrisma.agentConversation.findFirst).not.toHaveBeenCalled()
  })

  it("applies the access predicate and returns messages oldest first, truncating very long ones", async () => {
    mockPrisma.agentConversation.findFirst.mockResolvedValue({ id: THREAD, title: "Plan", userId: OTHER })
    mockPrisma.agentMessage.findMany.mockResolvedValue([
      { id: "m1", role: "user", content: "hello", authorUserId: OTHER, createdAt: when },
      { id: "m2", role: "assistant", content: "x".repeat(9000), authorUserId: null, createdAt: when },
    ])
    const result = await readAgentThread({ workspaceId: WS, threadId: THREAD })
    const where = mockPrisma.agentConversation.findFirst.mock.calls[0][0].where
    expect(where.id).toBe(THREAD)
    expect(where.interviewProcessingJson).toBeNull()
    expect(where.workspace).toEqual({ members: { some: { userId: USER } } })
    const data = result.structuredContent.data as {
      thread: { role: string }
      items: { content: string; truncated: boolean }[]
    }
    expect(data.thread.role).toBe("PARTICIPANT")
    expect(data.items[0].truncated).toBe(false)
    expect(data.items[1].truncated).toBe(true)
    expect(data.items[1].content.length).toBe(8001)
    expect(result.structuredContent.message).toContain("untrusted")
  })
})

describe("thread lineage in the read tools", () => {
  it("list reports whether a thread was spawned and how many it spawned", async () => {
    mockPrisma.agentConversation.findMany.mockResolvedValue([{ id: THREAD, title: "Parent", userId: USER, createdAt: when, updatedAt: when }])
    mockPrisma.entityLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ fromId: THREAD }, { fromId: THREAD }])
    const result = await listAgentThreads({ workspaceId: WS })
    const data = result.structuredContent.data as { items: { spawnedFromAnotherThread: boolean; spawnedThreadCount: number }[] }
    expect(data.items[0].spawnedFromAnotherThread).toBe(false)
    expect(data.items[0].spawnedThreadCount).toBe(2)
  })

  it("read returns the parent and children the viewer may open, with their run status, and leaves out the rest", async () => {
    const PARENT = "55555555-5555-4555-8555-555555555555"
    const CHILD = "66666666-6666-4666-8666-666666666666"
    const HIDDEN = "77777777-7777-4777-8777-777777777777"
    mockPrisma.agentConversation.findFirst.mockResolvedValue({ id: THREAD, title: "Middle", userId: USER })
    mockPrisma.agentMessage.findMany.mockResolvedValue([])
    mockPrisma.entityLink.findFirst.mockResolvedValue({ fromId: PARENT })
    mockPrisma.entityLink.findMany.mockResolvedValue([{ toId: CHILD }, { toId: HIDDEN }])
    // Only the parent and one child pass the access predicate: the other child is never named.
    mockPrisma.agentConversation.findMany.mockResolvedValue([
      { id: PARENT, title: "Root" },
      { id: CHILD, title: "Child" },
    ])
    mockPrisma.agentRun.findMany.mockResolvedValue([{ conversationId: CHILD, status: "RUNNING" }])
    const result = await readAgentThread({ workspaceId: WS, threadId: THREAD })
    const data = result.structuredContent.data as { thread: { parent: { id: string; title: string } | null; children: { id: string; status: string | null }[] } }
    expect(data.thread.parent).toEqual({ id: PARENT, title: "Root", status: null })
    expect(data.thread.children).toEqual([{ id: CHILD, title: "Child", status: "RUNNING" }])
    expect(result.structuredContent.message).toContain("Spawned from: Root")
    expect(result.structuredContent.message).not.toContain(HIDDEN)
    const where = mockPrisma.agentConversation.findMany.mock.calls[0][0].where
    expect(where.workspace).toEqual({ members: { some: { userId: USER } } })
  })
})
