/**
 * Unit tests for lib/links/thread-links.ts: the spawn limits, the lineage walks, and the single writer of AGENT_THREAD_SPAWNED.
 * The generic link service is mocked here; the registry contract test covers the type definition itself.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"

const service = vi.hoisted(() => ({ linkEntities: vi.fn(), deleteLinksForEntity: vi.fn() }))
vi.mock("@/lib/links/service", () => service)

import {
  checkSpawnLimits,
  descendantsOf,
  discardSpawnedThread,
  lineageOf,
  recordSpawnLink,
  spawnsForUserSince,
  spawnsSince,
  parentIdsOf,
  visibleLineage,
  type SpawnLimits,
} from "@/lib/links/thread-links"

const WS = "11111111-1111-4111-8111-111111111111"
const USER = "22222222-2222-4222-8222-222222222222"
const A1 = "33333333-3333-4333-8333-333333333333"
const A2 = "44444444-4444-4444-8444-444444444444"
const R1 = "55555555-5555-4555-8555-555555555555"

/** A fake entity_links table of parent -> child pairs, answering the two query shapes the module uses. */
function fakeLinks(pairs: [string, string][]) {
  return {
    entityLink: {
      findFirst: vi.fn(async ({ where }: { where: { toId: string } }) => {
        const hit = pairs.find(([, child]) => child === where.toId)
        return hit ? { fromId: hit[0] } : null
      }),
      findMany: vi.fn(async ({ where }: { where: { fromId: { in: string[] } } }) =>
        pairs.filter(([parent]) => where.fromId.in.includes(parent)).map(([, child]) => ({ toId: child })),
      ),
      count: vi.fn(async () => 2),
    },
  } as never
}

beforeEach(() => vi.resetAllMocks())

const LIMITS: SpawnLimits = { maxDepth: 2, maxPerRun: 3, maxPerTree: 5, maxPerDay: 20 }
const none = { parentDepth: 0, spawnedThisRun: 0, descendantsUnderRoot: 0, spawnedToday: 0 }

describe("checkSpawnLimits", () => {
  it("allows a thread under every limit, including exactly one below each", () => {
    expect(checkSpawnLimits(none, LIMITS)).toEqual({ allowed: true })
    expect(checkSpawnLimits({ parentDepth: 1, spawnedThisRun: 2, descendantsUnderRoot: 4, spawnedToday: 19 }, LIMITS)).toEqual({ allowed: true })
  })

  it("refuses at each limit with its own code (negative: at the limit, not just past it)", () => {
    expect(checkSpawnLimits({ ...none, parentDepth: 2 }, LIMITS)).toMatchObject({ allowed: false, code: "DEPTH_LIMIT" })
    expect(checkSpawnLimits({ ...none, spawnedThisRun: 3 }, LIMITS)).toMatchObject({ allowed: false, code: "RUN_LIMIT" })
    expect(checkSpawnLimits({ ...none, descendantsUnderRoot: 5 }, LIMITS)).toMatchObject({ allowed: false, code: "TREE_LIMIT" })
    expect(checkSpawnLimits({ ...none, spawnedToday: 20 }, LIMITS)).toMatchObject({ allowed: false, code: "DAY_LIMIT" })
  })

  it("reports depth first when several limits are hit", () => {
    expect(checkSpawnLimits({ parentDepth: 2, spawnedThisRun: 99, descendantsUnderRoot: 99, spawnedToday: 99 }, LIMITS)).toMatchObject({ allowed: false, code: "DEPTH_LIMIT" })
  })

  it("at depth 1 (the default) only a root thread may start threads: a started thread may not", () => {
    const strict = { ...LIMITS, maxDepth: 1 }
    expect(checkSpawnLimits({ ...none, parentDepth: 0 }, strict)).toEqual({ allowed: true })
    const refused = checkSpawnLimits({ ...none, parentDepth: 1 }, strict)
    expect(refused).toMatchObject({ allowed: false, code: "DEPTH_LIMIT" })
    expect(refused.allowed === false && refused.message).toMatch(/cannot start threads/)
  })

  it("reads every number from the limits it is given (nothing is hard-coded)", () => {
    expect(checkSpawnLimits({ ...none, spawnedThisRun: 1 }, { ...LIMITS, maxPerRun: 1 })).toMatchObject({ allowed: false, code: "RUN_LIMIT" })
    expect(checkSpawnLimits({ ...none, spawnedToday: 49 }, { ...LIMITS, maxPerDay: 50 })).toEqual({ allowed: true })
  })
})

describe("lineage walks", () => {
  const ROOT = "r"
  const A = "a"
  const B = "b"

  it("finds the depth and root of a thread by walking parent links", async () => {
    const db = fakeLinks([[ROOT, A], [A, B]])
    expect(await lineageOf(db, WS, ROOT)).toEqual({ depth: 0, rootId: ROOT })
    expect(await lineageOf(db, WS, A)).toEqual({ depth: 1, rootId: ROOT })
    expect(await lineageOf(db, WS, B)).toEqual({ depth: 2, rootId: ROOT })
  })

  it("stops on a corrupt cycle instead of looping", async () => {
    const result = await lineageOf(fakeLinks([[A, B], [B, A]]), WS, A)
    expect(result.depth).toBeLessThanOrEqual(5)
  })

  it("counts the threads started for one person in one workspace since a moment (the per-day cap)", async () => {
    const db = fakeLinks([])
    const since = new Date("2026-11-12T10:00:00.000Z")
    expect(await spawnsForUserSince(db, WS, "user-1", since)).toBe(2)
    const query = (db as unknown as { entityLink: { count: { mock: { calls: [{ where: Record<string, unknown> }][] } } } }).entityLink.count.mock.calls[0][0]
    expect(query.where).toEqual({ workspaceId: WS, linkType: "AGENT_THREAD_SPAWNED", createdById: "user-1", createdAt: { gte: since } })
  })

  it("collects every descendant of a root, breadth first, once", async () => {
    const db = fakeLinks([[ROOT, A], [ROOT, B], [A, "c"]])
    expect(await descendantsOf(db, WS, ROOT)).toEqual([A, B, "c"])
    expect(await descendantsOf(db, WS, B)).toEqual([])
  })

  it("counts the threads one conversation started since a moment", async () => {
    const db = fakeLinks([])
    const since = new Date("2026-11-12T10:00:00.000Z")
    expect(await spawnsSince(db, WS, ROOT, since)).toBe(2)
    const query = (db as unknown as { entityLink: { count: { mock: { calls: [{ where: Record<string, unknown> }][] } } } }).entityLink.count.mock.calls[0][0]
    expect(query.where).toMatchObject({ workspaceId: WS, linkType: "AGENT_THREAD_SPAWNED", fromId: ROOT, createdAt: { gte: since } })
  })
})

describe("writers", () => {
  it("recordSpawnLink writes parent to child through the internal writer, in the caller transaction", async () => {
    service.linkEntities.mockResolvedValue({ created: true })
    const tx = {} as never
    await recordSpawnLink(tx, { workspaceId: WS, parentId: "p", childId: "c", startedByUserId: USER, callerAgentId: A1, callerRunId: R1, childAgentId: A2 })
    expect(service.linkEntities).toHaveBeenCalledWith(tx, expect.objectContaining({
      linkType: "AGENT_THREAD_SPAWNED",
      fromId: "p",
      toId: "c",
      expectedWorkspaceId: WS,
      viaInternalWriter: true,
      // The audit record: the person it is attributed to, and the agent, run and agent-it-runs-as, as ids only.
      ctx: { source: "AGENT", createdById: USER },
      attrs: { callerAgentId: A1, callerRunId: R1, childAgentId: A2 },
    }))
  })

  it("discardSpawnedThread removes the links, the messages and the conversation", async () => {
    const tx = { agentMessage: { deleteMany: vi.fn() }, agentConversation: { deleteMany: vi.fn() } }
    await discardSpawnedThread(tx as never, "c")
    expect(service.deleteLinksForEntity).toHaveBeenCalledWith(tx, "AGENT_CONVERSATION", ["c"])
    expect(tx.agentMessage.deleteMany).toHaveBeenCalledWith({ where: { conversationId: "c" } })
    expect(tx.agentConversation.deleteMany).toHaveBeenCalledWith({ where: { id: "c" } })
  })
})

describe("visibleLineage (filtered by the SAME scope the reader used)", () => {
  const OTHER = "99999999-9999-4999-8999-999999999999"
  const personScope = { workspaceId: WS, workspace: { members: { some: { userId: OTHER } } }, interviewProcessingJson: null }
  const workspaceOnlyScope = { workspaceId: WS, visibility: "WORKSPACE", interviewProcessingJson: null }
  const idsOf = (where: Record<string, unknown>) => ((where.AND as { id?: { in: string[] } }[]).find((part) => part.id)!.id as { in: string[] }).in
  const prismaFor = (pairs: [string, string][], visible: string[]) => {
    return {
      entityLink: {
        findFirst: vi.fn(async ({ where }: { where: { toId: string } }) => {
          const hit = pairs.find(([, child]) => child === where.toId)
          return hit ? { fromId: hit[0] } : null
        }),
        findMany: vi.fn(async ({ where }: { where: { fromId: string } }) => pairs.filter(([parent]) => parent === where.fromId).map(([, child]) => ({ toId: child }))),
      },
      agentConversation: {
        findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => idsOf(where).filter((id) => visible.includes(id)).map((id) => ({ id, title: "T-" + id }))),
      },
      agentRun: { findMany: vi.fn(async () => []) },
    }
  }

  it("applies the caller's scope (a person's access rules, interview exclusion) to parent and children, composed with the id filter", async () => {
    const db = prismaFor([["p", "c"]], ["p", "c"])
    await visibleLineage(db as never, { workspaceId: WS, conversationId: "c", visibleWhere: personScope })
    const where = db.agentConversation.findMany.mock.calls[0][0].where as { AND: unknown[] }
    expect(where.AND[0]).toEqual(personScope)
    expect(idsOf(where as never).sort()).toEqual(["p"])
  })

  it("an agent turn's workspace-only scope is applied too: a private parent or child is never named", async () => {
    const db = prismaFor([["p", "c"], ["c", "k1"]], [])
    const lineage = await visibleLineage(db as never, { workspaceId: WS, conversationId: "c", visibleWhere: workspaceOnlyScope })
    expect(lineage).toEqual({ parent: null, children: [] })
    expect((db.agentConversation.findMany.mock.calls[0][0].where as { AND: unknown[] }).AND[0]).toEqual(workspaceOnlyScope)
  })

  it("does not let the scope's own AND clauses be overwritten", async () => {
    const db = prismaFor([["p", "c"]], ["p"])
    const scope = { workspaceId: WS, AND: [{ archivedAt: null }] }
    const lineage = await visibleLineage(db as never, { workspaceId: WS, conversationId: "c", visibleWhere: scope })
    expect(lineage.parent?.id).toBe("p")
    expect((db.agentConversation.findMany.mock.calls[0][0].where as { AND: unknown[] }).AND[0]).toEqual(scope)
  })

  it("leaves out, never names, a parent or child the viewer cannot open", async () => {
    const db = prismaFor([["p", "c"], ["c", "k1"], ["c", "k2"]], ["c", "k1"])
    const lineage = await visibleLineage(db as never, { workspaceId: WS, conversationId: "c", visibleWhere: personScope })
    expect(lineage.parent).toBeNull()
    expect(lineage.children.map((child) => child.id)).toEqual(["k1"])
    expect(JSON.stringify(lineage)).not.toContain("k2")
    expect(JSON.stringify(lineage)).not.toContain("T-p")
  })
})

describe("parentIdsOf (chat list nesting)", () => {
  it("queries only links where both child and parent are in the viewer's visible list in this workspace", async () => {
    const findMany = vi.fn(async (args: { where: Record<string, unknown> }) => (args.where ? [{ fromId: "p", toId: "c" }] : []))
    const out = await parentIdsOf({ entityLink: { findMany } } as never, WS, ["p", "c", "x"])
    expect(out).toEqual({ c: "p" })
    expect(findMany.mock.calls[0][0].where).toMatchObject({ workspaceId: WS, toId: { in: ["p", "c", "x"] }, fromId: { in: ["p", "c", "x"] } })
  })
  it("never returns a parent id that is not in the caller's visible list (private parent privacy)", async () => {
    const findMany = vi.fn(async () => [{ fromId: "private-parent", toId: "c" }])
    const out = await parentIdsOf({ entityLink: { findMany } } as never, WS, ["c", "x"])
    expect(out).toEqual({})
  })
  it("does not query for an empty page", async () => {
    const findMany = vi.fn()
    expect(await parentIdsOf({ entityLink: { findMany } } as never, WS, [])).toEqual({})
    expect(findMany).not.toHaveBeenCalled()
  })
})
