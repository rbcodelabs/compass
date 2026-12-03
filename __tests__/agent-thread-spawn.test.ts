/**
 * Unit tests for start_agent_thread (lib/agent-thread-spawn.ts). They pin the guardrails agreed in SOL-40: only a live run of a
 * NAMED agent, the same person as invoker, the spawn limits, the usage and agent caps, one transaction for the child and its link,
 * and cleanup when the run cannot be created.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"

const m = vi.hoisted(() => ({
  actor: vi.fn(),
  resolveRunAgent: vi.fn(),
  createAgentRun: vi.fn(),
  usage: vi.fn(),
  caps: vi.fn(),
  lineageOf: vi.fn(),
  spawnsSince: vi.fn(),
  descendantsOf: vi.fn(),
  recordSpawnLink: vi.fn(),
  discardSpawnedThread: vi.fn(),
  launch: vi.fn(),
  tx: { agentConversation: { create: vi.fn() } },
  FakeSelectionError: class extends Error {
    constructor(message: string, readonly code: string) {
      super(message)
    }
  },
  FakeRunError: class extends Error {
    constructor(message: string, readonly status: number, readonly code: string) {
      super(message)
    }
  },
}))
const { FakeSelectionError, FakeRunError } = m

vi.mock("next/server", () => ({ after: vi.fn() }))
vi.mock("@/lib/db", () => ({ default: () => ({}) }))
vi.mock("@/lib/mcp-authz", () => ({ getMcpActor: m.actor }))
vi.mock("@/lib/agent-attribution", () => ({ authorColumn: async () => ({ authorUserId: "user-1" }) }))
vi.mock("@/lib/agent-limits", () => ({ checkAgentUsageLimit: m.usage, checkAgentRunCaps: m.caps }))
vi.mock("@/lib/workspace-anthropic-key", () => ({ resolveWorkspaceAgentModel: async () => ({ ok: true, provider: "anthropic" }) }))
vi.mock("@/lib/agent-harness", () => ({ resolveAgentHarness: () => "claude", resolveGatewayCredential: async () => undefined }))
vi.mock("@/lib/agent-runtime-config", () => ({ getGoldenSnapshotId: async () => "snap-1" }))
vi.mock("@/lib/agent-sandbox-class", () => ({ resolveRunSnapshot: async () => ({ ok: true, snapshotId: "snap-1" }) }))
vi.mock("@/lib/agent-runtime-snapshots", () => ({ getRuntimeSnapshot: async () => null }))
vi.mock("@/lib/agent-run-identity", () => ({ AgentSelectionError: m.FakeSelectionError, resolveRunAgent: m.resolveRunAgent }))
vi.mock("@/lib/agent-runs", () => ({
  AgentRunError: m.FakeRunError,
  DEFAULT_AGENT_RUN_BUDGET_MS: 1000,
  agentRunsAvailable: async () => true,
  agentRunAttributionAvailable: async () => true,
  createAgentRun: m.createAgentRun,
}))
vi.mock("@/lib/agent-run-launch", () => ({ launchQueuedAgentRun: m.launch }))
vi.mock("@/lib/agent-run-sandbox", () => ({ workspaceFraming: () => "FRAMING" }))
vi.mock("@/lib/compass-url", () => ({ trustedCompassBaseUrl: () => new URL("https://compass.test") }))
vi.mock("@/lib/agent-credential-source", () => ({ agentRunCredentialSource: () => "workspace", logAgentRunCredentialSource: () => {} }))
vi.mock("@/lib/typed-links", () => ({ runTypedLinkTransaction: async (_p: unknown, work: (tx: unknown) => unknown) => work(m.tx) }))
vi.mock("@/lib/links/thread-links", async () => {
  const actual = await vi.importActual("@/lib/links/thread-links")
  return { ...(actual as object), lineageOf: m.lineageOf, spawnsSince: m.spawnsSince, descendantsOf: m.descendantsOf, recordSpawnLink: m.recordSpawnLink, discardSpawnedThread: m.discardSpawnedThread }
})

import { startAgentThread } from "@/lib/agent-thread-spawn"

const WS = "11111111-1111-4111-8111-111111111111"
const USER = "22222222-2222-4222-8222-222222222222"
const AGENT = "33333333-3333-4333-8333-333333333333"
const OTHER_AGENT = "44444444-4444-4444-8444-444444444444"
const PARENT = "55555555-5555-4555-8555-555555555555"

const prisma = {
  agentRun: { findFirst: vi.fn() },
  workspace: { findFirst: vi.fn() },
  agentConversation: { findFirst: vi.fn() },
  agentMessage: { create: vi.fn() },
}
const defer = vi.fn(async (task: () => Promise<unknown>) => void (await task()))
const deps = { prisma: prisma as never, getSnapshotId: async () => "snap-1", defer, launch: m.launch, origin: () => "https://compass.test", env: {} }

const run = (overrides: Record<string, unknown> = {}) => startAgentThread({ workspaceId: WS, prompt: "Audit the access checks", ...overrides }, deps)
const message = (result: { structuredContent: { message: string } }) => result.structuredContent.message

beforeEach(() => {
  vi.resetAllMocks()
  m.actor.mockReturnValue({ purpose: "AGENT_TURN", userId: USER, agentId: AGENT, credentialId: "key-1", scopeWorkspaceId: WS })
  prisma.agentRun.findFirst.mockResolvedValue({ id: "run-parent", conversationId: PARENT, workspaceId: WS, createdAt: new Date("2026-11-12T10:00:00Z") })
  prisma.workspace.findFirst.mockResolvedValue({ id: WS, name: "Compass Internal", slug: "compass-internal", organization: { slug: "bankrate" } })
  prisma.agentConversation.findFirst.mockResolvedValue({ title: "Plan agent thread tools" })
  prisma.agentMessage.create.mockResolvedValue({ id: "msg-1" })
  m.lineageOf.mockResolvedValue({ depth: 0, rootId: PARENT })
  m.spawnsSince.mockResolvedValue(0)
  m.descendantsOf.mockResolvedValue([])
  m.resolveRunAgent.mockResolvedValue({ id: AGENT, name: "Developer", instructions: null, model: null })
  m.usage.mockResolvedValue({ allowed: true })
  m.caps.mockResolvedValue({ allowed: true })
  m.createAgentRun.mockResolvedValue({ run: { id: "run-child", deadlineAt: new Date() }, workerToken: "tok", sandboxName: "sbx" })
  m.launch.mockResolvedValue({ started: true })
  defer.mockImplementation(async (task: () => Promise<unknown>) => void (await task()))
})

describe("who may start a thread", () => {
  it("refuses the built-in assistant (no agent id) and starts nothing", async () => {
    m.actor.mockReturnValue({ purpose: "AGENT_TURN", userId: USER, agentId: null, credentialId: "key-1", scopeWorkspaceId: WS })
    const result = await run()
    expect(result.structuredContent.ok).toBe(false)
    expect(message(result)).toContain("named agent")
    expect(m.tx.agentConversation.create).not.toHaveBeenCalled()
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses a person or the service key", async () => {
    m.actor.mockReturnValue({ purpose: "USER", userId: USER, scopeWorkspaceId: WS })
    expect((await run()).structuredContent.ok).toBe(false)
    m.actor.mockReturnValue({ purpose: "SERVICE", userId: null })
    expect((await run()).structuredContent.ok).toBe(false)
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the key is not scoped to the requested workspace", async () => {
    m.actor.mockReturnValue({ purpose: "AGENT_TURN", userId: USER, agentId: AGENT, credentialId: "key-1", scopeWorkspaceId: "other-workspace" })
    expect((await run()).structuredContent.ok).toBe(false)
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the calling run is no longer live", async () => {
    prisma.agentRun.findFirst.mockResolvedValue(null)
    const result = await run()
    expect(message(result)).toContain("No live run")
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the live run belongs to a different workspace than the one requested (cross-workspace)", async () => {
    prisma.agentRun.findFirst.mockResolvedValue({ id: "run-parent", conversationId: PARENT, workspaceId: "99999999-9999-4999-8999-999999999999", createdAt: new Date() })
    const result = await run()
    expect(result.structuredContent.ok).toBe(false)
    expect(m.tx.agentConversation.create).not.toHaveBeenCalled()
    expect(m.createAgentRun).not.toHaveBeenCalled()
    expect(m.launch).not.toHaveBeenCalled()
  })

  it("looks the calling run up by the turn key alone and creates the child for the actor, never for a user named elsewhere", async () => {
    await run()
    expect(prisma.agentRun.findFirst.mock.calls[0][0].where.apiKeyId).toBe("key-1")
    expect(m.tx.agentConversation.create.mock.calls[0][0].data).toMatchObject({ workspaceId: WS, userId: USER })
    expect(m.tx.agentConversation.create.mock.calls[0][0].data).not.toHaveProperty("visibility")
  })

  it("refuses an empty prompt and a prompt over the limit", async () => {
    expect((await run({ prompt: "   " })).structuredContent.ok).toBe(false)
    expect(message(await run({ prompt: "x".repeat(8001) }))).toContain("too long")
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })
})

describe("limits", () => {
  it("refuses at the depth limit without creating anything", async () => {
    m.lineageOf.mockResolvedValue({ depth: 2, rootId: "root" })
    const result = await run()
    expect(result.structuredContent.data).toEqual({ code: "DEPTH_LIMIT" })
    expect(m.tx.agentConversation.create).not.toHaveBeenCalled()
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses after 3 threads in one run, and counts from the start of the calling run", async () => {
    m.spawnsSince.mockResolvedValue(3)
    const result = await run()
    expect(result.structuredContent.data).toEqual({ code: "TURN_LIMIT" })
    expect(m.spawnsSince).toHaveBeenCalledWith(expect.anything(), WS, PARENT, new Date("2026-11-12T10:00:00Z"))
  })

  it("refuses when the tree already has 5 spawned threads", async () => {
    m.descendantsOf.mockResolvedValue(["a", "b", "c", "d", "e"])
    expect((await run()).structuredContent.data).toEqual({ code: "ROOT_LIMIT" })
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the person is over their daily usage limit", async () => {
    m.usage.mockResolvedValue({ allowed: false, reason: "Daily limit reached." })
    const result = await run()
    expect(message(result)).toContain("Daily limit reached.")
    expect(m.usage).toHaveBeenCalledWith(USER)
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the agent is at its run cap", async () => {
    m.caps.mockResolvedValue({ allowed: false, reason: "Too many runs." })
    expect(message(await run())).toContain("Too many runs.")
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the person may not run the requested agent", async () => {
    m.resolveRunAgent.mockRejectedValue(new FakeSelectionError("nope", "AGENT_NOT_INVOKABLE"))
    const result = await run({ agentId: OTHER_AGENT })
    expect(result.structuredContent.ok).toBe(false)
    expect(result.structuredContent.data).toEqual({ code: "AGENT_NOT_INVOKABLE" })
    expect(m.resolveRunAgent).toHaveBeenCalledWith(expect.anything(), { userId: USER, workspaceId: WS, requestedAgentId: OTHER_AGENT })
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })
})

describe("starting a thread", () => {
  it("creates the child and its parent link in one transaction, attributes the run to the same person, and launches it", async () => {
    const result = await run({ title: "Access audit" })
    expect(result.structuredContent.ok).toBe(true)

    const created = m.tx.agentConversation.create.mock.calls[0][0].data
    expect(created).toMatchObject({ workspaceId: WS, userId: USER, title: "Access audit" })
    expect(m.recordSpawnLink).toHaveBeenCalledWith(m.tx, { workspaceId: WS, parentId: PARENT, childId: created.id })

    expect(m.createAgentRun).toHaveBeenCalledWith(expect.objectContaining({ conversationId: created.id, workspaceId: WS, userId: USER, agentId: AGENT, invokedByUserId: USER, kind: "CHAT" }))

    const brief = prisma.agentMessage.create.mock.calls[0][0].data.content as string
    expect(brief).toContain("Plan agent thread tools")
    expect(brief).toContain(PARENT)
    expect(brief).toContain("Audit the access checks")

    expect(defer).toHaveBeenCalledTimes(1)
    const launched = m.launch.mock.calls[0][0]
    expect(launched).toMatchObject({ userId: USER, snapshotId: "snap-1", sandboxName: "sbx", workerToken: "tok" })
    expect(launched.agent.id).toBe(AGENT)
    expect(launched.prompt).toContain("FRAMING")
    expect(launched.prompt).toContain("Audit the access checks")

    expect(result.structuredContent.data).toMatchObject({ threadId: created.id, runId: "run-child", parentId: PARENT, depth: 1, agentName: "Developer" })
    expect(message(result)).toContain("/bankrate/compass-internal/agent?c=" + created.id)
  })

  it("runs the child as the calling agent unless another is named, and takes the title from the first prompt line", async () => {
    await run({ prompt: "First line of the brief\nMore detail" })
    expect(m.resolveRunAgent).toHaveBeenCalledWith(expect.anything(), { userId: USER, workspaceId: WS, requestedAgentId: AGENT })
    expect(m.tx.agentConversation.create.mock.calls[0][0].data.title).toBe("First line of the brief")
  })

  it("reports the child depth when started from a child thread", async () => {
    m.lineageOf.mockResolvedValue({ depth: 1, rootId: "root" })
    expect((await run()).structuredContent.data).toMatchObject({ depth: 2 })
  })

  it("removes the child and its link, and launches nothing, when the run cannot be created", async () => {
    m.createAgentRun.mockRejectedValue(new FakeRunError("A run is already in flight", 409, "RUN_IN_FLIGHT"))
    const result = await run()
    expect(result.structuredContent.ok).toBe(false)
    expect(result.structuredContent.data).toEqual({ code: "RUN_IN_FLIGHT" })
    const childId = m.tx.agentConversation.create.mock.calls[0][0].data.id
    expect(m.discardSpawnedThread).toHaveBeenCalledWith(m.tx, childId)
    expect(m.launch).not.toHaveBeenCalled()
  })

  it("also cleans up before rethrowing an unexpected failure", async () => {
    m.createAgentRun.mockRejectedValue(new Error("database is down"))
    await expect(run()).rejects.toThrow("database is down")
    expect(m.discardSpawnedThread).toHaveBeenCalledTimes(1)
    expect(m.launch).not.toHaveBeenCalled()
  })
})
