import { describe, expect, it, vi } from "vitest"

const append = vi.fn()
const heartbeat = vi.fn()
const finalize = vi.fn()
vi.mock("@/lib/agent-runs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-runs")>()),
  appendAgentRunEvents: (...a: unknown[]) => append(...a),
  recordAgentRunHeartbeat: (...a: unknown[]) => heartbeat(...a),
  finalizeAgentRun: (...a: unknown[]) => finalize(...a),
}))
vi.mock("@/lib/agent-sandbox", () => ({ stopSandboxByName: vi.fn() }))
vi.mock("@/lib/agent-mcp-key", () => ({ revokeAgentMcpKey: vi.fn() }))
vi.mock("@/lib/pm-agent-service", () => ({ finishInterviewProcessing: vi.fn(), reportPmAgentFailure: vi.fn() }))

import { AgentRunError } from "@/lib/agent-runs"
import { createPrismaRunChannelStore } from "@/lib/agent-run-channel-store"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const NOW = new Date("2026-11-06T12:00:00.000Z")
const RUN = "33333333-3333-4333-8333-333333333333"

function prismaWith(channel: Record<string, unknown>, run: Record<string, unknown> = {}) {
  return {
    agentRunChannel: { createMany: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), ...channel },
    agentRun: { findUnique: vi.fn(), findMany: vi.fn(), ...run },
  } as Any
}

describe("lease claim", () => {
  it("takes a fresh run at epoch 1", async () => {
    const prisma = prismaWith({ createMany: vi.fn().mockResolvedValue({ count: 1 }) })
    const store = createPrismaRunChannelStore(prisma, () => NOW)
    await expect(store.claim(RUN, "a", 45_000)).resolves.toEqual({ epoch: 1 })
    expect(prisma.agentRunChannel.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true, data: [expect.objectContaining({ runId: RUN, ownerId: "a", epoch: 1, expiresAt: new Date(NOW.getTime() + 45_000) })] }))
    expect(prisma.agentRunChannel.updateMany).not.toHaveBeenCalled()
  })

  it("takes over a lapsed (or its own) lease by incrementing the epoch, conditional on that", async () => {
    const prisma = prismaWith({
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({ ownerId: "a", epoch: 4 }),
    })
    await expect(createPrismaRunChannelStore(prisma, () => NOW).claim(RUN, "a", 45_000)).resolves.toEqual({ epoch: 4 })
    const call = prisma.agentRunChannel.updateMany.mock.calls[0]![0]
    expect(call.where).toEqual({ runId: RUN, OR: [{ ownerId: "a" }, { expiresAt: { lt: NOW } }] })
    expect(call.data).toMatchObject({ ownerId: "a", epoch: { increment: 1 } })
  })

  it("refuses when someone else holds an unexpired lease, and when it lost a race between the update and the read", async () => {
    const held = prismaWith({ createMany: vi.fn().mockResolvedValue({ count: 0 }), updateMany: vi.fn().mockResolvedValue({ count: 0 }) })
    await expect(createPrismaRunChannelStore(held, () => NOW).claim(RUN, "a", 45_000)).resolves.toBeNull()
    const raced = prismaWith({ createMany: vi.fn().mockResolvedValue({ count: 0 }), updateMany: vi.fn().mockResolvedValue({ count: 1 }), findUnique: vi.fn().mockResolvedValue({ ownerId: "b", epoch: 9 }) })
    await expect(createPrismaRunChannelStore(raced, () => NOW).claim(RUN, "a", 45_000)).resolves.toBeNull()
  })
})

describe("renew and release", () => {
  it("renews only for the same owner and epoch, and reports whether it still owns the lease", async () => {
    const prisma = prismaWith({ updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }) })
    const store = createPrismaRunChannelStore(prisma, () => NOW)
    await expect(store.renew(RUN, "a", 2, 45_000)).resolves.toBe(true)
    await expect(store.renew(RUN, "a", 2, 45_000)).resolves.toBe(false)
    expect(prisma.agentRunChannel.updateMany.mock.calls[0]![0]).toMatchObject({ where: { runId: RUN, ownerId: "a", epoch: 2 }, data: { expiresAt: new Date(NOW.getTime() + 45_000) } })
  })

  it("release lapses the lease at once, only for the owner and epoch that hold it", async () => {
    const prisma = prismaWith({ updateMany: vi.fn().mockResolvedValue({ count: 1 }) })
    await createPrismaRunChannelStore(prisma, () => NOW).release(RUN, "a", 2)
    expect(prisma.agentRunChannel.updateMany).toHaveBeenCalledWith({ where: { runId: RUN, ownerId: "a", epoch: 2 }, data: { expiresAt: new Date(0), updatedAt: NOW } })
  })
})

describe("reads and run writes", () => {
  it("lastSeq is the run's stored lastSeq, 0 when the run is gone", async () => {
    const prisma = prismaWith({}, { findUnique: vi.fn().mockResolvedValueOnce({ lastSeq: 17 }).mockResolvedValueOnce(null) })
    const store = createPrismaRunChannelStore(prisma, () => NOW)
    await expect(store.lastSeq(RUN)).resolves.toBe(17)
    await expect(store.lastSeq(RUN)).resolves.toBe(0)
  })

  it("appends and heartbeats as the trusted channel, never with a worker token", async () => {
    const prisma = prismaWith({})
    const store = createPrismaRunChannelStore(prisma, () => NOW)
    await store.append(RUN, [{ seq: 1, type: "agent", payload: {} }])
    await store.heartbeat(RUN)
    expect(append).toHaveBeenCalledWith({ prisma, runId: RUN, trusted: true, events: [{ seq: 1, type: "agent", payload: {} }] })
    expect(heartbeat).toHaveBeenCalledWith({ prisma, runId: RUN, trusted: true })
  })

  it("swallows a heartbeat that raced the run ending, but not a database failure", async () => {
    const store = createPrismaRunChannelStore(prismaWith({}), () => NOW)
    heartbeat.mockRejectedValueOnce(new AgentRunError("gone", 401, "INVALID_WORKER_TOKEN"))
    await expect(store.heartbeat(RUN)).resolves.toBeUndefined()
    heartbeat.mockRejectedValueOnce(new Error("connection lost"))
    await expect(store.heartbeat(RUN)).rejects.toThrow("connection lost")
  })

  it("finalizes through the same function the HTTP callback uses, with the outcome unchanged", async () => {
    const prisma = prismaWith({})
    await createPrismaRunChannelStore(prisma, () => NOW).finalize(RUN, { status: "SUCCEEDED", text: "ok", usage: null })
    expect(finalize).toHaveBeenCalledWith({ prisma, runId: RUN, status: "SUCCEEDED", text: "ok", usage: null })
  })
})

describe("adoption", () => {
  it("lists lapsed leases whose run is still queued or running, oldest first", async () => {
    const prisma = prismaWith(
      { findMany: vi.fn().mockResolvedValue([{ runId: "r2" }]) },
      { findMany: vi.fn().mockResolvedValue([{ id: "r1" }, { id: "r2" }]) },
    )
    await expect(createPrismaRunChannelStore(prisma, () => NOW).listAdoptable(5)).resolves.toEqual(["r2"])
    expect(prisma.agentRun.findMany).toHaveBeenCalledWith({ where: { status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } })
    expect(prisma.agentRunChannel.findMany).toHaveBeenCalledWith({
      where: { runId: { in: ["r1", "r2"] }, expiresAt: { lt: NOW } },
      select: { runId: true },
      take: 5,
      orderBy: { expiresAt: "asc" },
    })
  })

  it("does not look at channel leases when no run is queued or running", async () => {
    const prisma = prismaWith({}, { findMany: vi.fn().mockResolvedValue([]) })
    await expect(createPrismaRunChannelStore(prisma, () => NOW).listAdoptable(5)).resolves.toEqual([])
    expect(prisma.agentRunChannel.findMany).not.toHaveBeenCalled()
  })

  it("makes a released live run immediately adoptable and prevents >40 released terminal rows from starving an orphaned live run", async () => {
    type ChannelRow = { runId: string; ownerId: string; epoch: number; expiresAt: Date }
    const channels = new Map<string, ChannelRow>()
    const runs = new Map<string, { id: string; status: string }>()
    let clock = new Date(NOW.getTime() - 60_000)

    const prisma = {
      agentRunChannel: {
        createMany: vi.fn(async ({ data }: { data: ChannelRow[] }) => {
          let count = 0
          for (const row of data) {
            if (!channels.has(row.runId)) {
              channels.set(row.runId, { ...row })
              count += 1
            }
          }
          return { count }
        }),
        updateMany: vi.fn(async ({ where, data }: Any) => {
          const cur = channels.get(where.runId)
          if (!cur) return { count: 0 }
          if (where.ownerId !== undefined && cur.ownerId !== where.ownerId) return { count: 0 }
          if (where.epoch !== undefined && cur.epoch !== where.epoch) return { count: 0 }
          if (data.expiresAt !== undefined) cur.expiresAt = data.expiresAt
          return { count: 1 }
        }),
        findMany: vi.fn(async ({ where, take, orderBy }: Any) => {
          const ids = where?.runId?.in ? new Set<string>(where.runId.in) : null
          const gt: Date | undefined = where?.expiresAt?.gt
          const lt: Date | undefined = where?.expiresAt?.lt
          const dir = orderBy?.expiresAt === "desc" ? -1 : 1
          return [...channels.values()]
            .filter((row) => (ids ? ids.has(row.runId) : true) && (gt ? row.expiresAt > gt : true) && (lt ? row.expiresAt < lt : true))
            .sort((a, b) => (a.expiresAt.getTime() - b.expiresAt.getTime()) * dir)
            .slice(0, take)
            .map((row) => ({ runId: row.runId }))
        }),
      },
      agentRun: {
        findMany: vi.fn(async ({ where, take }: Any) => {
          const ids = where?.id?.in ? new Set<string>(where.id.in) : null
          const statuses = new Set<string>(where.status.in)
          const matched = [...runs.values()]
            .filter((run) => (ids ? ids.has(run.id) : true) && statuses.has(run.status))
            .map((run) => ({ id: run.id }))
          return take !== undefined ? matched.slice(0, take) : matched
        }),
      },
    } as Any

    const store = createPrismaRunChannelStore(prisma, () => clock)

    // 50 finished runs that claimed and released their lease (setting expiresAt = 1970-01-01).
    for (let i = 0; i < 50; i += 1) {
      const id = `finished-${i}`
      runs.set(id, { id, status: "SUCCEEDED" })
      const claimed = await store.claim(id, "container-a", 45_000)
      expect(claimed).toEqual({ epoch: 1 })
      await store.release(id, "container-a", claimed!.epoch)
    }

    // Case 1: A live RUNNING run whose lease was explicitly released is adoptable at once.
    const releasedLiveId = "released-live-run"
    runs.set(releasedLiveId, { id: releasedLiveId, status: "RUNNING" })
    const liveClaim = await store.claim(releasedLiveId, "shutting-down", 45_000)
    expect(await store.listAdoptable(10)).toEqual([])
    await store.release(releasedLiveId, "shutting-down", liveClaim!.epoch)
    expect(await store.listAdoptable(10)).toEqual([releasedLiveId])

    // Case 2: An orphaned live RUNNING run whose lease lapsed naturally is also returned (not starved by the 50 released terminal rows).
    const orphanId = "orphan-live-run"
    runs.set(orphanId, { id: orphanId, status: "RUNNING" })
    await store.claim(orphanId, "dead-container", 30_000)

    clock = NOW
    await expect(store.listAdoptable(10)).resolves.toEqual([releasedLiveId, orphanId])
  })
})
