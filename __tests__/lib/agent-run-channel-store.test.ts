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
      { findMany: vi.fn().mockResolvedValue([{ runId: "r1" }, { runId: "r2" }]) },
      { findMany: vi.fn().mockResolvedValue([{ id: "r2" }]) },
    )
    await expect(createPrismaRunChannelStore(prisma, () => NOW).listAdoptable(5)).resolves.toEqual(["r2"])
    expect(prisma.agentRunChannel.findMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: NOW } }, select: { runId: true }, take: 20, orderBy: { expiresAt: "asc" } })
    expect(prisma.agentRun.findMany).toHaveBeenCalledWith({ where: { id: { in: ["r1", "r2"] }, status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true }, take: 5 })
  })

  it("does not look at runs when no lease has lapsed", async () => {
    const prisma = prismaWith({ findMany: vi.fn().mockResolvedValue([]) })
    await expect(createPrismaRunChannelStore(prisma, () => NOW).listAdoptable(5)).resolves.toEqual([])
    expect(prisma.agentRun.findMany).not.toHaveBeenCalled()
  })
})
