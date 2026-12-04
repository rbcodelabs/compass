import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AppPrismaClient } from "@/lib/db"

const mocks = vi.hoisted(() => ({
  checkAgentUsageLimit: vi.fn(),
  checkAgentRunCaps: vi.fn(),
  resolveWorkspaceAgentModel: vi.fn(),
  resolveAcpHarnessAuth: vi.fn(),
  resolveRunSnapshot: vi.fn(),
  resolveRunAgent: vi.fn(),
  createAgentRun: vi.fn(),
  findActiveAgentRun: vi.fn(),
  planAgentSession: vi.fn(),
  loadConversationAttribution: vi.fn(),
  authorColumn: vi.fn(),
  readWorkspaceAgentGithub: vi.fn(),
  mintAgentGithubEnv: vi.fn(),
  readAgentGitAuthor: vi.fn(),
}))

vi.mock("next/server", () => ({ after: () => { throw new Error("outside request scope") } }))
vi.mock("@/lib/db", () => ({ default: () => ({}) }))
vi.mock("@/lib/agent-limits", () => ({
  checkAgentUsageLimit: mocks.checkAgentUsageLimit,
  checkAgentRunCaps: mocks.checkAgentRunCaps,
}))
vi.mock("@/lib/workspace-anthropic-key", () => ({
  resolveWorkspaceAgentModel: mocks.resolveWorkspaceAgentModel,
}))
vi.mock("@/lib/agent-acp-auth", () => ({
  resolveAcpHarnessAuth: mocks.resolveAcpHarnessAuth,
}))
vi.mock("@/lib/agent-runtime-config", () => ({
  getGoldenSnapshotId: async () => "snap-std",
}))
vi.mock("@/lib/agent-sandbox-class", () => ({
  resolveRunSnapshot: mocks.resolveRunSnapshot,
}))
vi.mock("@/lib/agent-run-identity", () => ({
  AgentSelectionError: class extends Error {
    constructor(message: string, readonly code: string) {
      super(message)
    }
  },
  resolveRunAgent: mocks.resolveRunAgent,
}))
vi.mock("@/lib/agent-runs", () => ({
  AgentRunError: class extends Error {
    constructor(message: string, readonly status: number, readonly code: string) {
      super(message)
    }
  },
  DEFAULT_AGENT_RUN_BUDGET_MS: 600_000,
  agentRunsAvailable: async () => true,
  agentRunAttributionAvailable: async () => true,
  createAgentRun: mocks.createAgentRun,
  findActiveAgentRun: mocks.findActiveAgentRun,
}))
vi.mock("@/lib/agent-session", () => ({
  planAgentSession: mocks.planAgentSession,
  buildResumePrompt: (_gap: unknown, msg: string) => msg,
}))
vi.mock("@/lib/agent-attribution", () => ({
  loadConversationAttribution: mocks.loadConversationAttribution,
  authorColumn: mocks.authorColumn,
}))
vi.mock("@/lib/agent-github-repos", () => ({
  readWorkspaceAgentGithub: mocks.readWorkspaceAgentGithub,
}))
vi.mock("@/lib/github-app-token", () => ({
  mintAgentGithubEnv: mocks.mintAgentGithubEnv,
}))
vi.mock("@/lib/agent-git-author", () => ({
  readAgentGitAuthor: mocks.readAgentGitAuthor,
  gitAuthorEnv: () => ({}),
}))
vi.mock("@/lib/agent-github-access", () => ({
  developerNpmToken: () => undefined,
}))
vi.mock("@/lib/sandbox-provider-select", () => ({
  sandboxAppOrigin: (origin: string) => origin,
}))
vi.mock("@/lib/compass-url", () => ({
  trustedCompassBaseUrl: () => new URL("https://compass.test"),
}))

import { startConversationContinuationRun } from "@/lib/agent-continuation-run"
import { fireScheduledWakeupById } from "@/lib/agent-scheduled-wakeups"
import { artifactRevisionConversationId } from "@/lib/artifact-revision-conversation"
import { drainArtifactRevisionQueue } from "@/lib/artifact-revision-drain"

function makePrisma(opts: {
  agentHarness?: string | null
  latestRunAgentId?: string | null
  wakeup?: {
    id: string
    workspaceId: string
    conversationId: string
    userId: string
    agentId: string | null
    fireAt: Date
    reason: string | null
    prompt: string
    status: string
  }
} = {}) {
  const agentMessageCreate = vi.fn(async () => ({ id: "msg-1" }))
  const wakeupUpdate = vi.fn(async () => ({ id: opts.wakeup?.id ?? "wk-1" }))
  const wakeupUpdateMany = vi.fn(async () => ({ count: 1 }))

  const prisma = {
    workspace: {
      findFirst: vi.fn(async () => ({
        id: "ws-1",
        name: "Compass",
        slug: "compass",
        organization: { slug: "rbcodelabs" },
      })),
    },
    agentConversation: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => ({
        targetType: "ARTIFACT",
        targetId: "art-1",
        agentMode: "MENTION_ONLY",
        archivedAt: null,
      })),
      update: vi.fn(async () => ({ id: "conv-1" })),
    },
    agentRun: {
      findFirst: vi.fn(async () => (opts.latestRunAgentId !== undefined ? { agentId: opts.latestRunAgentId } : null)),
      findUnique: vi.fn(async () => ({ createdAt: new Date("2026-12-04T10:00:00Z") })),
    },
    agent: {
      findUnique: vi.fn(async () => ({ harness: opts.agentHarness ?? null })),
    },
    agentMessage: {
      create: agentMessageCreate,
      findMany: vi.fn(async () => []),
    },
    agentScheduledWakeup: {
      findUnique: vi.fn(async () => opts.wakeup ?? null),
      updateMany: wakeupUpdateMany,
      update: wakeupUpdate,
    },
  } as unknown as AppPrismaClient

  return { prisma, agentMessageCreate, wakeupUpdate, wakeupUpdateMany }
}

describe("startConversationContinuationRun multi-harness resolution", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.findActiveAgentRun.mockResolvedValue(null)
    mocks.checkAgentUsageLimit.mockResolvedValue({ allowed: true })
    mocks.checkAgentRunCaps.mockResolvedValue({ allowed: true })
    mocks.resolveWorkspaceAgentModel.mockResolvedValue({
      ok: true,
      provider: "anthropic",
      apiKey: "sk-ant-test",
      credentialSource: "workspace",
    })
    mocks.resolveAcpHarnessAuth.mockResolvedValue({ ok: true, files: [] })
    mocks.resolveRunSnapshot.mockResolvedValue({
      ok: true,
      snapshotId: "snap-std",
      sandboxClass: "STANDARD",
    })
    mocks.planAgentSession.mockResolvedValue({ enabled: false })
    mocks.loadConversationAttribution.mockResolvedValue({ shared: false, labelFor: () => "User" })
    mocks.authorColumn.mockResolvedValue({ authorUserId: "user-1" })
    mocks.readWorkspaceAgentGithub.mockResolvedValue({ repos: [], access: "none" })
    mocks.mintAgentGithubEnv.mockResolvedValue(null)
    mocks.readAgentGitAuthor.mockResolvedValue(null)
    mocks.createAgentRun.mockResolvedValue({
      run: { id: "run-cont-1", deadlineAt: new Date("2026-12-04T11:00:00Z") },
      workerToken: "wk-tok",
      sandboxName: "sbx-cont-1",
    })
  })

  it("integration: runs a Claude-model agent continuation on claude even while AGENT_HARNESS=antigravity", async () => {
    const { prisma } = makePrisma({ agentHarness: null })
    mocks.resolveRunAgent.mockResolvedValue({
      id: "agent-claude",
      name: "Claude Engineer",
      instructions: "Be thorough.",
      model: "claude-sonnet-5",
    })
    const launch = vi.fn(async () => ({ started: true }))
    const homelabEnv = {
      AGENT_HARNESS: "antigravity",
      AGENT_ENABLED_HARNESSES: "claude,antigravity,opencode-acp",
      ANTHROPIC_API_KEY: "sk-ant-env",
    }

    const outcome = await startConversationContinuationRun(
      {
        conversationId: "conv-1",
        workspaceId: "ws-1",
        userId: "user-1",
        message: "Continue after wake-up",
        preferredAgentId: "agent-claude",
      },
      {
        prisma,
        getSnapshotId: async () => "snap-std",
        launch,
        env: homelabEnv,
      },
    )

    expect(outcome).toEqual({ status: "started", runId: "run-cont-1", conversationId: "conv-1" })
    expect(mocks.checkAgentUsageLimit).toHaveBeenCalledWith("user-1", {
      workspaceId: "ws-1",
      harness: "claude",
      env: homelabEnv,
    })
    expect(mocks.resolveWorkspaceAgentModel).toHaveBeenCalledWith(prisma, "ws-1", homelabEnv)
    expect(mocks.resolveAcpHarnessAuth).not.toHaveBeenCalled()
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: "claude",
        agent: expect.objectContaining({ id: "agent-claude", model: "claude-sonnet-5" }),
      }),
    )
  })

  it("preserves a per-chat Claude model override on built-in continuations while AGENT_HARNESS=antigravity", async () => {
    const { prisma } = makePrisma({ agentHarness: null })
    mocks.resolveRunAgent.mockResolvedValue(null)
    const launch = vi.fn(async () => ({ started: true }))
    const homelabEnv = {
      AGENT_HARNESS: "antigravity",
      AGENT_ENABLED_HARNESSES: "claude,antigravity",
    }

    const outcome = await startConversationContinuationRun(
      {
        conversationId: "conv-1",
        workspaceId: "ws-1",
        userId: "user-1",
        message: "Drain queued artifact feedback",
        preferredAgentId: null,
        preferredModel: "claude-sonnet-5",
      },
      {
        prisma,
        getSnapshotId: async () => "snap-std",
        launch,
        env: homelabEnv,
      },
    )

    expect(outcome).toEqual({ status: "started", runId: "run-cont-1", conversationId: "conv-1" })
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: "claude",
        modelOverride: "claude-sonnet-5",
      }),
    )
    expect(mocks.createAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-sonnet-5" }),
    )
  })

  it("fails closed with HARNESS_DISABLED when model-inferred harness is disabled, leaving no run in flight", async () => {
    const { prisma, agentMessageCreate } = makePrisma({ agentHarness: null })
    mocks.resolveRunAgent.mockResolvedValue({
      id: "agent-claude",
      name: "Claude Engineer",
      instructions: null,
      model: "claude-sonnet-5",
    })
    const launch = vi.fn(async () => ({ started: true }))

    const outcome = await startConversationContinuationRun(
      {
        conversationId: "conv-1",
        workspaceId: "ws-1",
        userId: "user-1",
        message: "Continue",
        preferredAgentId: "agent-claude",
      },
      {
        prisma,
        getSnapshotId: async () => "snap-std",
        launch,
        env: { AGENT_HARNESS: "antigravity" },
      },
    )

    expect(outcome).toMatchObject({ status: "refused", code: "HARNESS_DISABLED" })
    expect(mocks.createAgentRun).not.toHaveBeenCalled()
    expect(agentMessageCreate).not.toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
  })

  it("fails closed with MODEL_HARNESS_MISMATCH when agent.harness and agent.model disagree, leaving no run in flight", async () => {
    const { prisma, agentMessageCreate } = makePrisma({ agentHarness: "antigravity" })
    mocks.resolveRunAgent.mockResolvedValue({
      id: "agent-mismatch",
      name: "Mismatched Agent",
      instructions: null,
      model: "claude-sonnet-5",
    })
    const launch = vi.fn(async () => ({ started: true }))

    const outcome = await startConversationContinuationRun(
      {
        conversationId: "conv-1",
        workspaceId: "ws-1",
        userId: "user-1",
        message: "Continue",
        preferredAgentId: "agent-mismatch",
      },
      {
        prisma,
        getSnapshotId: async () => "snap-std",
        launch,
        env: { AGENT_HARNESS: "antigravity", AGENT_ENABLED_HARNESSES: "claude,antigravity" },
      },
    )

    expect(outcome).toMatchObject({ status: "refused", code: "MODEL_HARNESS_MISMATCH" })
    expect(mocks.createAgentRun).not.toHaveBeenCalled()
    expect(agentMessageCreate).not.toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
  })

  it("scheduled wake-up marks the wakeup FAILED with a clear message when continuation refuses with HARNESS_DISABLED", async () => {
    const now = new Date("2026-12-04T12:00:00Z")
    const { prisma, wakeupUpdate } = makePrisma({
      agentHarness: null,
      wakeup: {
        id: "wk-1",
        workspaceId: "ws-1",
        conversationId: "conv-1",
        userId: "user-1",
        agentId: "agent-claude",
        fireAt: new Date("2026-12-04T11:59:00Z"),
        reason: "Check CI",
        prompt: "Check if CI is green",
        status: "PENDING",
      },
    })
    mocks.resolveRunAgent.mockResolvedValue({
      id: "agent-claude",
      name: "Claude Engineer",
      instructions: null,
      model: "claude-sonnet-5",
    })

    const res = await fireScheduledWakeupById(prisma, "wk-1", {
      now,
      continuationDeps: {
        prisma,
        getSnapshotId: async () => "snap-std",
        launch: vi.fn(async () => ({ started: true })),
        env: { AGENT_HARNESS: "antigravity" },
      },
    })

    expect(res).toMatchObject({ status: "failed", wakeupId: "wk-1" })
    if (res.status === "failed") {
      expect(res.reason).toContain("HARNESS_DISABLED")
    }
    expect(wakeupUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "wk-1" },
        data: expect.objectContaining({
          status: "FAILED",
          failureReason: expect.stringContaining("HARNESS_DISABLED"),
        }),
      }),
    )
    expect(mocks.createAgentRun).not.toHaveBeenCalled()
  })

  it("artifact revision queue drain routes a Claude-model run onto claude while AGENT_HARNESS=antigravity", async () => {
    const convId = artifactRevisionConversationId("ws-1", "art-1")
    const { prisma } = makePrisma({ agentHarness: null })
    ;(prisma.agentMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { content: "@agent tighten spacing", authorName: "Rick" },
    ])
    mocks.resolveRunAgent.mockResolvedValue(null)
    const launch = vi.fn(async () => ({ started: true }))
    const defer = vi.fn(async (task: () => Promise<unknown>) => { await task() })
    const homelabEnv = {
      AGENT_HARNESS: "antigravity",
      AGENT_ENABLED_HARNESSES: "claude,antigravity",
    }

    const result = await drainArtifactRevisionQueue(
      prisma,
      { id: "run-prev", conversationId: convId, workspaceId: "ws-1", userId: "user-1", agentId: null, model: "claude-sonnet-5" },
      (input) =>
        startConversationContinuationRun(input, {
          prisma,
          getSnapshotId: async () => "snap-std",
          defer,
          launch,
          env: homelabEnv,
        }),
    )

    expect(result).toEqual({ started: true, pending: 1 })
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: "claude",
        modelOverride: "claude-sonnet-5",
      }),
    )
  })
})
