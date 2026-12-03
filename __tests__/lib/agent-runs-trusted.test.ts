/**
 * `trusted` on appendAgentRunEvents / recordAgentRunHeartbeat (lib/agent-runs.ts): the app's own run channel has no worker token.
 * The token path must be exactly what it was; the trusted path needs a live run and nothing else; a caller giving neither is refused.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/agent-sandbox", () => ({ stopSandboxByName: vi.fn() }))
vi.mock("@/lib/agent-mcp-key", () => ({ revokeAgentMcpKey: vi.fn() }))
vi.mock("@/lib/pm-agent-service", () => ({ finishInterviewProcessing: vi.fn(), reportPmAgentFailure: vi.fn() }))

import { agentRunSandboxName, appendAgentRunEvents, hashAgentRunWorkerToken, recordAgentRunHeartbeat } from "@/lib/agent-runs"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const NOW = new Date("2026-09-25T12:00:00.000Z")
const RUN_ID = "11111111-1111-4111-8111-111111111111"
const TOKEN = "t".repeat(43)

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    conversationId: "c-1",
    workspaceId: "ws-1",
    userId: "user-1",
    status: "RUNNING",
    kind: "CHAT",
    claimId: null,
    apiKeyId: "key-1",
    sandboxName: agentRunSandboxName(RUN_ID),
    packProvenance: "[]",
    model: null,
    workerTokenHash: hashAgentRunWorkerToken(TOKEN),
    deadlineAt: new Date(NOW.getTime() + 60_000),
    lastSeq: 0,
    eventCount: 0,
    payloadBytes: 0,
    ...overrides,
  }
}

function fakePrisma(row: Record<string, unknown> | null) {
  const prisma: Any = {
    agentRun: {
      findUnique: vi.fn().mockResolvedValue(row),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue({}),
    },
    agentRunEvent: { findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn().mockResolvedValue({}) },
    agentAuditLog: { createMany: vi.fn().mockResolvedValue({}) },
    agentMessage: { findMany: vi.fn().mockResolvedValue([]) },
    agentRunQuestion: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn().mockResolvedValue([]),
  }
  prisma.$transaction = (fn: (tx: Any) => Promise<unknown>) => fn(prisma)
  return prisma
}

const events = [{ seq: 1, type: "agent" as const, payload: {} }]

beforeEach(() => vi.clearAllMocks())

describe("appendAgentRunEvents", () => {
  it("token path unchanged: the right token is accepted, a wrong one, a terminal run and a passed deadline are refused", async () => {
    const ok = await appendAgentRunEvents({ prisma: fakePrisma(runRow()), runId: RUN_ID, rawToken: TOKEN, events, now: NOW })
    expect(ok.acceptedSeqs).toEqual([1])
    for (const [row, token] of [
      [runRow(), "x".repeat(43)],
      [runRow({ status: "SUCCEEDED" }), TOKEN],
      [runRow({ deadlineAt: NOW }), TOKEN],
      [null, TOKEN],
    ] as const) {
      await expect(appendAgentRunEvents({ prisma: fakePrisma(row), runId: RUN_ID, rawToken: token, events, now: NOW })).rejects.toMatchObject({ status: 401, code: "INVALID_WORKER_TOKEN" })
    }
  })

  it("a call with neither a token nor trusted is refused like a bad token, and writes nothing", async () => {
    const prisma = fakePrisma(runRow())
    await expect(appendAgentRunEvents({ prisma, runId: RUN_ID, events, now: NOW } as Any)).rejects.toMatchObject({ status: 401, code: "INVALID_WORKER_TOKEN" })
    await expect(appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: false, events, now: NOW } as Any)).rejects.toMatchObject({ code: "INVALID_WORKER_TOKEN" })
    expect(prisma.agentRunEvent.createMany).not.toHaveBeenCalled()
  })

  it("trusted: accepts events for a live run with no token, even past its deadline", async () => {
    const prisma = fakePrisma(runRow({ deadlineAt: new Date(NOW.getTime() - 1_000) }))
    const result = await appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events, now: NOW })
    expect(result.acceptedSeqs).toEqual([1])
    expect(prisma.agentRunEvent.createMany).toHaveBeenCalled()
  })

  it("trusted: still refuses a terminal run and a missing run", async () => {
    for (const row of [runRow({ status: "SUCCEEDED" }), runRow({ status: "CANCELED" }), null]) {
      const prisma = fakePrisma(row)
      await expect(appendAgentRunEvents({ prisma, runId: RUN_ID, trusted: true, events, now: NOW })).rejects.toMatchObject({ status: 401, code: "INVALID_WORKER_TOKEN" })
      expect(prisma.agentRunEvent.createMany).not.toHaveBeenCalled()
    }
  })
})

describe("recordAgentRunHeartbeat", () => {
  it("token path unchanged: the right token beats, a wrong one is refused", async () => {
    const prisma = fakePrisma(runRow())
    await expect(recordAgentRunHeartbeat({ prisma, runId: RUN_ID, rawToken: TOKEN, now: NOW })).resolves.toMatchObject({ status: "RUNNING" })
    await expect(recordAgentRunHeartbeat({ prisma: fakePrisma(runRow()), runId: RUN_ID, rawToken: "x".repeat(43), now: NOW })).rejects.toMatchObject({ code: "INVALID_WORKER_TOKEN" })
  })

  it("neither token nor trusted is refused before any lookup", async () => {
    const prisma = fakePrisma(runRow())
    await expect(recordAgentRunHeartbeat({ prisma, runId: RUN_ID, now: NOW } as Any)).rejects.toMatchObject({ status: 401, code: "INVALID_WORKER_TOKEN" })
    expect(prisma.agentRun.updateMany).not.toHaveBeenCalled()
  })

  it("trusted: beats a live run with no token, refuses a terminal or missing one", async () => {
    const prisma = fakePrisma(runRow())
    await expect(recordAgentRunHeartbeat({ prisma, runId: RUN_ID, trusted: true, now: NOW })).resolves.toMatchObject({ status: "RUNNING" })
    expect(prisma.agentRun.updateMany).toHaveBeenCalled()
    for (const row of [runRow({ status: "FAILED" }), null]) {
      await expect(recordAgentRunHeartbeat({ prisma: fakePrisma(row), runId: RUN_ID, trusted: true, now: NOW })).rejects.toMatchObject({ code: "INVALID_WORKER_TOKEN" })
    }
  })
})
