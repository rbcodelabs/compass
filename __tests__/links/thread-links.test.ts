/**
 * Unit tests for lib/links/thread-links.ts: the spawn limits, the lineage walks, and the single writer of AGENT_THREAD_SPAWNED.
 * The generic link service is mocked here; the registry contract test covers the type definition itself.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"

const service = vi.hoisted(() => ({ linkEntities: vi.fn(), deleteLinksForEntity: vi.fn() }))
vi.mock("@/lib/links/service", () => service)

import {
  MAX_SPAWNS_PER_ROOT,
  MAX_SPAWNS_PER_TURN,
  MAX_SPAWN_DEPTH,
  checkSpawnLimits,
  descendantsOf,
  discardSpawnedThread,
  lineageOf,
  recordSpawnLink,
  spawnsSince,
  parentIdsOf,
  visibleLineage,
} from "@/lib/links/thread-links"

const WS = "11111111-1111-4111-8111-111111111111"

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

describe("checkSpawnLimits", () => {
  it("allows a thread under every limit", () => {
    expect(checkSpawnLimits({ parentDepth: 0, spawnedThisTurn: 0, descendantsUnderRoot: 0 })).toEqual({ allowed: true })
    expect(checkSpawnLimits({ parentDepth: MAX_SPAWN_DEPTH - 1, spawnedThisTurn: MAX_SPAWNS_PER_TURN - 1, descendantsUnderRoot: MAX_SPAWNS_PER_ROOT - 1 })).toEqual({ allowed: true })
  })

  it("refuses at the depth limit, per run, and per tree, each with its own code", () => {
    expect(checkSpawnLimits({ parentDepth: MAX_SPAWN_DEPTH, spawnedThisTurn: 0, descendantsUnderRoot: 0 })).toMatchObject({ allowed: false, code: "DEPTH_LIMIT" })
    expect(checkSpawnLimits({ parentDepth: 0, spawnedThisTurn: MAX_SPAWNS_PER_TURN, descendantsUnderRoot: 0 })).toMatchObject({ allowed: false, code: "TURN_LIMIT" })
    expect(checkSpawnLimits({ parentDepth: 0, spawnedThisTurn: 0, descendantsUnderRoot: MAX_SPAWNS_PER_ROOT })).toMatchObject({ allowed: false, code: "ROOT_LIMIT" })
  })

  it("reports depth first when several limits are hit", () => {
    const result = checkSpawnLimits({ parentDepth: MAX_SPAWN_DEPTH, spawnedThisTurn: 99, descendantsUnderRoot: 99 })
    expect(result).toMatchObject({ allowed: false, code: "DEPTH_LIMIT" })
  })

  it("keeps the agreed numbers: depth 2, 3 per run, 5 per tree", () => {
    expect([MAX_SPAWN_DEPTH, MAX_SPAWNS_PER_TURN, MAX_SPAWNS_PER_ROOT]).toEqual([2, 3, 5])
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
    expect(result.depth).toBeLessThanOrEqual(MAX_SPAWN_DEPTH + 2)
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
    await recordSpawnLink(tx, { workspaceId: WS, parentId: "p", childId: "c" })
    expect(service.linkEntities).toHaveBeenCalledWith(tx, expect.objectContaining({
      linkType: "AGENT_THREAD_SPAWNED",
      fromId: "p",
      toId: "c",
      expectedWorkspaceId: WS,
      viaInternalWriter: true,
      ctx: { source: "AGENT", createdById: null },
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

describe("visibleLineage (access-filtered)", () => {
  const OTHER = "99999999-9999-4999-8999-999999999999"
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
        findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => ((where.id as { in: string[] }).in).filter((id) => visible.includes(id)).map((id) => ({ id, title: "T-" + id }))),
      },
      agentRun: { findMany: vi.fn(async () => []) },
    }
  }

  it("applies the viewer access predicate (workspace membership, interview exclusion) to parent and children", async () => {
    const db = prismaFor([["p", "c"]], ["p", "c"])
    await visibleLineage(db as never, { workspaceId: WS, userId: OTHER, conversationId: "c" })
    const where = db.agentConversation.findMany.mock.calls[0][0].where as Record<string, unknown>
    expect(where.workspace).toEqual({ members: { some: { userId: OTHER } } })
    expect(where.workspaceId).toBe(WS)
    expect(where.interviewProcessingJson).toBeNull()
  })

  it("leaves out, never names, a parent or child the viewer cannot open", async () => {
    const db = prismaFor([["p", "c"], ["c", "k1"], ["c", "k2"]], ["c", "k1"])
    const lineage = await visibleLineage(db as never, { workspaceId: WS, userId: OTHER, conversationId: "c" })
    expect(lineage.parent).toBeNull()
    expect(lineage.children.map((child) => child.id)).toEqual(["k1"])
    expect(JSON.stringify(lineage)).not.toContain("k2")
    expect(JSON.stringify(lineage)).not.toContain("T-p")
  })
})

describe("parentIdsOf (chat list nesting)", () => {
  it("queries only the given conversations in the given workspace and maps child to parent", async () => {
    const findMany = vi.fn(async (args: { where: Record<string, unknown> }) => (args.where ? [{ fromId: "p", toId: "c" }] : []))
    const out = await parentIdsOf({ entityLink: { findMany } } as never, WS, ["c", "x"])
    expect(out).toEqual({ c: "p" })
    expect(findMany.mock.calls[0][0].where).toMatchObject({ workspaceId: WS, toId: { in: ["c", "x"] } })
  })
  it("does not query for an empty page", async () => {
    const findMany = vi.fn()
    expect(await parentIdsOf({ entityLink: { findMany } } as never, WS, [])).toEqual({})
    expect(findMany).not.toHaveBeenCalled()
  })
})
