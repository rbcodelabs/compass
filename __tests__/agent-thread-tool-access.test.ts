/**
 * Access-model tests for list_agent_threads / read_agent_thread. Unlike agent-thread-tool-handlers.test.ts, which pins the
 * shape of the where clause, these run the REAL accessibleConversationsWhere predicate against fixture rows through a small
 * in-memory evaluator, so a handler that drops or weakens the predicate fails on behaviour (cross-workspace, cross-user,
 * removed member, interview thread), not on a string match.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

const actor = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock("@/lib/mcp-authz", () => ({ getMcpActor: actor.get }))
const agents = vi.hoisted(() => ({ find: vi.fn() }))
vi.mock("@/lib/agent-access", () => ({
  isAgentIdentityActor: (a: { purpose?: string; agentId?: string | null }) => a.purpose === "AGENT" || (a.purpose === "AGENT_TURN" && !!a.agentId),
}))
vi.mock("@/lib/agent-ownership", () => ({
  findAgentById: agents.find,
  agentOwner: (a: { ownerType?: string | null; ownerUserId?: string | null; ownerWorkspaceId?: string | null }) =>
    (a.ownerType ?? "USER") === "USER" ? (a.ownerUserId ? { type: "USER" } : null) : a.ownerWorkspaceId ? { type: "WORKSPACE" } : null,
}))

type Row = {
  id: string
  workspaceId: string
  userId: string
  title: string | null
  visibility: string | null
  interviewProcessingJson: unknown | null
  participants: { userId: string; workspaceId: string; removedAt: Date | null }[]
  createdAt: Date
  updatedAt: Date
}

const WS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const WS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const ALICE = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"
const BOB = "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2"
const MEMBERS: Record<string, string[]> = { [WS_A]: [ALICE, BOB], [WS_B]: [BOB] } // Alice is NOT a member of WS_B

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0")
const when = new Date("2026-11-03T12:00:00.000Z")
const row = (n: number, over: Partial<Row>): Row => ({
  id: id(n), workspaceId: WS_A, userId: BOB, title: "t" + n, visibility: null, interviewProcessingJson: null,
  participants: [], createdAt: when, updatedAt: when, ...over,
})

const ROWS: Row[] = [
  row(1, { userId: ALICE, title: "alice-own" }),
  row(2, { userId: BOB, title: "bob-private" }),
  row(3, { userId: BOB, title: "bob-shared-with-alice", participants: [{ userId: ALICE, workspaceId: WS_A, removedAt: null }] }),
  row(4, { userId: BOB, title: "bob-removed-alice", participants: [{ userId: ALICE, workspaceId: WS_A, removedAt: when }] }),
  row(5, { userId: ALICE, title: "alice-interview", interviewProcessingJson: { a: 1 } }),
  row(6, { userId: BOB, title: "bob-interview-participant", interviewProcessingJson: { a: 1 }, participants: [{ userId: ALICE, workspaceId: WS_A, removedAt: null }] }),
  row(7, { userId: BOB, workspaceId: WS_B, title: "other-workspace" }),
  row(8, { userId: BOB, title: "bob-workspace-visible", visibility: "WORKSPACE" }),
]

/** Evaluates exactly the where-shape accessibleConversationsWhere / the handlers produce; an unknown key throws so it cannot pass silently. */
function matches(r: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "id" || k === "workspaceId" || k === "userId" || k === "visibility") return (r as Record<string, unknown>)[k] === v
    if (k === "interviewProcessingJson") return v === null ? r.interviewProcessingJson === null : false
    if (k === "workspace") {
      const uid = (v as { members: { some: { userId: string } } }).members.some.userId
      return (MEMBERS[r.workspaceId] ?? []).includes(uid)
    }
    if (k === "participants") {
      const s = (v as { some: { userId: string; workspaceId: string; removedAt: null } }).some
      return r.participants.some(p => p.userId === s.userId && p.workspaceId === s.workspaceId && p.removedAt === s.removedAt)
    }
    if (k === "OR") return (v as Record<string, unknown>[]).some(c => matches(r, c))
    throw new Error("evaluator does not understand where key " + k)
  })
}

const messages = [{ id: "m1", role: "user", content: "secret plan", authorUserId: BOB, createdAt: when }]
const mockPrisma = {
  agentConversation: {
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => ROWS.filter(r => matches(r, where))),
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => ROWS.find(r => matches(r, where)) ?? null),
  },
  agentMessage: { findMany: vi.fn(async () => messages) },
  entityLink: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
  agentRun: { findMany: vi.fn(async () => []) },
}
vi.mock("@/lib/db", () => ({ default: () => mockPrisma }))

import { listAgentThreads, readAgentThread } from "@/lib/agent-thread-tool-handlers"

const asUser = (userId: string) => actor.get.mockReturnValue({ userId, purpose: "USER" })
const titles = async (ws: string) => {
  const res = await listAgentThreads({ workspaceId: ws })
  return (res.structuredContent.data as { items: { title: string }[] }).items.map(i => i.title).sort()
}

beforeEach(() => vi.clearAllMocks())

describe("list_agent_threads access", () => {
  it("returns only own, invited (active), and workspace-visible threads of the requested workspace", async () => {
    asUser(ALICE)
    expect(await titles(WS_A)).toEqual(["alice-own", "bob-shared-with-alice", "bob-workspace-visible"])
  })

  it("never returns another user's private thread, a removed-participant thread, or interview threads that are not the caller's own", async () => {
    asUser(ALICE)
    const got = await titles(WS_A)
    for (const hidden of ["bob-private", "bob-removed-alice", "bob-interview-participant", "other-workspace"]) expect(got).not.toContain(hidden)
  })

  it("never returns the caller's own interview/handoff thread over MCP", async () => {
    asUser(ALICE)
    expect(await titles(WS_A)).not.toContain("alice-interview")
  })

  it("returns nothing for a workspace the caller is not a member of, even when it holds their user's threads elsewhere", async () => {
    asUser(ALICE)
    expect(await titles(WS_B)).toEqual([])
  })
})

describe("read_agent_thread access", () => {
  it("reads an owned thread", async () => {
    asUser(ALICE)
    const res = await readAgentThread({ workspaceId: WS_A, threadId: id(1) })
    expect(res.structuredContent.ok).toBe(true)
  })

  it("refuses another user's private thread, identically to a nonexistent one", async () => {
    asUser(ALICE)
    const hidden = await readAgentThread({ workspaceId: WS_A, threadId: id(2) })
    const missing = await readAgentThread({ workspaceId: WS_A, threadId: id(99) })
    expect(hidden.structuredContent.ok).toBe(false)
    expect(hidden.structuredContent.message).toBe(missing.structuredContent.message.replace(id(99), id(2)))
    expect(mockPrisma.agentMessage.findMany).not.toHaveBeenCalled()
  })

  it("refuses a thread from another workspace even when the caller names their own workspace", async () => {
    asUser(BOB)
    const res = await readAgentThread({ workspaceId: WS_A, threadId: id(7) })
    expect(res.structuredContent.ok).toBe(false)
  })

  it("refuses a removed participant, and a participant on an interview thread", async () => {
    asUser(ALICE)
    for (const n of [4, 6, 5]) {
      expect((await readAgentThread({ workspaceId: WS_A, threadId: id(n) })).structuredContent.ok).toBe(false)
    }
    expect(mockPrisma.agentMessage.findMany).not.toHaveBeenCalled()
  })

  it("refuses a caller who is no longer a workspace member", async () => {
    asUser("ffffffff-ffff-4fff-8fff-ffffffffffff")
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(8) })).structuredContent.ok).toBe(false)
  })
})

describe("service identity", () => {
  it("is refused by both tools even if the actor carries a user id", async () => {
    actor.get.mockReturnValue({ userId: ALICE, purpose: "SERVICE" })
    expect((await listAgentThreads({ workspaceId: WS_A })).structuredContent.ok).toBe(false)
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(1) })).structuredContent.ok).toBe(false)
    expect(mockPrisma.agentConversation.findMany).not.toHaveBeenCalled()
    expect(mockPrisma.agentConversation.findFirst).not.toHaveBeenCalled()
  })
})

describe("agent identities", () => {
  const asAgent = (userId: string, agent: Record<string, unknown> | null) => {
    actor.get.mockReturnValue({ userId, purpose: "AGENT_TURN", agentId: "agent-1" })
    agents.find.mockResolvedValue(agent)
  }
  beforeEach(() => { process.env.AGENT_THREADS_READ_PRIVATE = "1" })
  afterEach(() => { delete process.env.AGENT_THREADS_READ_PRIVATE })

  it("lets a personal (USER-owned) agent see what its owner sees", async () => {
    asAgent(ALICE, { ownerType: "USER", ownerUserId: ALICE })
    expect(await titles(WS_A)).toEqual(["alice-own", "bob-shared-with-alice", "bob-workspace-visible"])
  })

  it("limits a shared (WORKSPACE-owned) agent to workspace-visible threads, never the invoker's private or invited ones", async () => {
    asAgent(ALICE, { ownerType: "WORKSPACE", ownerWorkspaceId: WS_A })
    expect(await titles(WS_A)).toEqual(["bob-workspace-visible"])
    for (const n of [1, 3]) expect((await readAgentThread({ workspaceId: WS_A, threadId: id(n) })).structuredContent.ok).toBe(false)
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(8) })).structuredContent.ok).toBe(true)
  })

  it("fails closed to workspace-visible threads when the agent or its owner cannot be established", async () => {
    asAgent(ALICE, null)
    expect(await titles(WS_A)).toEqual(["bob-workspace-visible"])
    asAgent(ALICE, { ownerType: "USER", ownerUserId: null })
    expect(await titles(WS_A)).toEqual(["bob-workspace-visible"])
  })

  it("still never returns interview threads to a shared agent", async () => {
    asAgent(ALICE, { ownerType: "WORKSPACE", ownerWorkspaceId: WS_A })
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(5) })).structuredContent.ok).toBe(false)
  })
})

describe("agent turns: workspace-visible by default, private reads are an explicit opt-in", () => {
  afterEach(() => { delete process.env.AGENT_THREADS_READ_PRIVATE })
  const asTurn = (userId: string, agentId?: string, agent: Record<string, unknown> | null = null) => {
    actor.get.mockReturnValue({ userId, purpose: "AGENT_TURN", ...(agentId ? { agentId } : {}) })
    agents.find.mockResolvedValue(agent)
  }

  it("hides the running user's own, invited and other private threads by default (read = not found)", async () => {
    asTurn(ALICE)
    expect(await titles(WS_A)).toEqual(["bob-workspace-visible"])
    for (const n of [1, 3, 2]) expect((await readAgentThread({ workspaceId: WS_A, threadId: id(n) })).structuredContent.ok).toBe(false)
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(8) })).structuredContent.ok).toBe(true)
  })

  it("also hides them from a personal (USER-owned) agent identity by default", async () => {
    asTurn(ALICE, "agent-1", { ownerType: "USER", ownerUserId: ALICE })
    expect(await titles(WS_A)).toEqual(["bob-workspace-visible"])
  })

  it("shows the running user's own, invited and workspace threads when AGENT_THREADS_READ_PRIVATE=1", async () => {
    process.env.AGENT_THREADS_READ_PRIVATE = "1"
    asTurn(ALICE)
    expect(await titles(WS_A)).toEqual(["alice-own", "bob-shared-with-alice", "bob-workspace-visible"])
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(1) })).structuredContent.ok).toBe(true)
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(2) })).structuredContent.ok).toBe(false) // someone else's private
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(5) })).structuredContent.ok).toBe(false) // interview, even own
  })

  it("only an exact value of 1 opts in", async () => {
    for (const v of ["0", "true", ""]) {
      process.env.AGENT_THREADS_READ_PRIVATE = v
      asTurn(ALICE)
      expect(await titles(WS_A)).toEqual(["bob-workspace-visible"])
    }
  })

  it("never shows a shared agent the invoker's private threads, even with the opt-in", async () => {
    process.env.AGENT_THREADS_READ_PRIVATE = "1"
    asTurn(ALICE, "agent-2", { ownerType: "WORKSPACE", ownerWorkspaceId: WS_A })
    expect(await titles(WS_A)).toEqual(["bob-workspace-visible"])
    expect((await readAgentThread({ workspaceId: WS_A, threadId: id(1) })).structuredContent.ok).toBe(false)
  })

  it("leaves a person's own key (USER) unchanged with the flag off", async () => {
    asUser(ALICE)
    expect(await titles(WS_A)).toEqual(["alice-own", "bob-shared-with-alice", "bob-workspace-visible"])
  })

  it("keeps the page cap and not-found text for agents", async () => {
    asTurn(ALICE)
    const hidden = await readAgentThread({ workspaceId: WS_A, threadId: id(1) })
    expect(hidden.structuredContent.message).toBe('Thread "' + id(1) + '" not found or access denied.')
    expect(mockPrisma.agentMessage.findMany).not.toHaveBeenCalled()
  })
})
