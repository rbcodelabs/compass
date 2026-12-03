import { describe, it, expect, vi, beforeEach } from "vitest"

const mockAgentMessage = { aggregate: vi.fn() }
vi.mock("@/lib/db", () => ({ default: () => ({ agentMessage: mockAgentMessage }) }))

const mockResolveWorkspaceModel = vi.fn()
vi.mock("@/lib/workspace-anthropic-key", () => ({ resolveWorkspaceAgentModel: (...a: unknown[]) => mockResolveWorkspaceModel(...a) }))

import { checkAgentUsageLimit, remainingAgentSpendUsd, resolveSpendCapMode, spendCapApplies } from "@/lib/agent-limits"

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.AGENT_MAX_TURNS_PER_DAY
  delete process.env.AGENT_MAX_COST_USD_PER_DAY
  delete process.env.AGENT_SPEND_CAP_MODE
  delete process.env.AGENT_MODEL_PROVIDER
  delete process.env.AGENT_HARNESS
})

describe("checkAgentUsageLimit", () => {
  it("allows a user under both caps", async () => {
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 3 }, _sum: { costUsd: 0.5 } })
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
    // Scoped by user + role + a 24h window.
    const arg = mockAgentMessage.aggregate.mock.calls[0][0]
    expect(arg.where.role).toBe("assistant")
    // Charged to whoever asked; rows from before sharing (no author) fall to the owner.
    expect(arg.where.OR).toEqual([{ authorUserId: "user-1" }, { authorUserId: null, conversation: { userId: "user-1" } }])
    expect(arg.where.createdAt.gte).toBeInstanceOf(Date)
  })

  it("falls back to the owner-only query before migration 080 is applied", async () => {
    mockAgentMessage.aggregate
      .mockRejectedValueOnce(Object.assign(new Error("column missing"), { code: "P2022" }))
      .mockResolvedValueOnce({ _count: { _all: 1 }, _sum: { costUsd: 0.1 } })
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
    expect(mockAgentMessage.aggregate.mock.calls[1][0].where.conversation).toEqual({ userId: "user-1" })
  })

  it("does not swallow other database errors", async () => {
    mockAgentMessage.aggregate.mockRejectedValue(new Error("connection reset"))
    await expect(checkAgentUsageLimit("user-1")).rejects.toThrow("connection reset")
  })

  it("blocks when the turn count cap is reached", async () => {
    process.env.AGENT_MAX_TURNS_PER_DAY = "5"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 5 }, _sum: { costUsd: 0.1 } })
    const r = await checkAgentUsageLimit("user-1")
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.reason).toMatch(/turn limit/)
  })

  it("blocks when the cost cap is reached", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "2"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 4 }, _sum: { costUsd: 2.5 } })
    const r = await checkAgentUsageLimit("user-1")
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.reason).toMatch(/spend limit/)
  })

  it("treats a null cost sum as zero", async () => {
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { costUsd: null } })
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
  })
})

describe("remainingAgentSpendUsd", () => {
  it("is the daily allowance minus the trailing spend, from the same aggregate the limit uses", async () => {
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 3 }, _sum: { costUsd: 4 } })
    expect(await remainingAgentSpendUsd("user-1")).toBe(6)
    expect(mockAgentMessage.aggregate.mock.calls[0][0].where.OR).toEqual([{ authorUserId: "user-1" }, { authorUserId: null, conversation: { userId: "user-1" } }])
  })

  it("honours AGENT_MAX_COST_USD_PER_DAY and never goes negative", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "2"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 3 }, _sum: { costUsd: 5 } })
    expect(await remainingAgentSpendUsd("user-1")).toBe(0)
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { costUsd: null } })
    expect(await remainingAgentSpendUsd("user-1")).toBe(2)
  })

  it("throws on a database error so the caller can fail closed", async () => {
    mockAgentMessage.aggregate.mockRejectedValue(new Error("connection reset"))
    await expect(remainingAgentSpendUsd("user-1")).rejects.toThrow("connection reset")
  })
})

describe("AGENT_SPEND_CAP_MODE", () => {
  const overCap = () => mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 4 }, _sum: { costUsd: 50 } })
  beforeEach(() => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    overCap()
  })

  it("parses the mode; anything unrecognised keeps the cap on", () => {
    expect(resolveSpendCapMode({})).toBe("on")
    expect(resolveSpendCapMode({ AGENT_SPEND_CAP_MODE: " Off " })).toBe("off")
    expect(resolveSpendCapMode({ AGENT_SPEND_CAP_MODE: "api-key-only" })).toBe("api-key-only")
    expect(resolveSpendCapMode({ AGENT_SPEND_CAP_MODE: "disabled" })).toBe("on")
  })

  it("spendCapApplies: only the subscription is exempt under api-key-only", () => {
    expect(spendCapApplies("on", "claude-subscription")).toBe(true)
    expect(spendCapApplies("off", "platform-api-key")).toBe(false)
    expect(spendCapApplies("api-key-only", "claude-subscription")).toBe(false)
    for (const s of ["platform-api-key", "workspace-api-key", "bedrock", "gateway"] as const) expect(spendCapApplies("api-key-only", s)).toBe(true)
    expect(spendCapApplies("api-key-only", null)).toBe(true)
  })

  it("default mode still blocks a subscription deployment (unchanged behaviour)", async () => {
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    expect((await checkAgentUsageLimit("u", { workspaceId: "w" })).allowed).toBe(false)
  })

  it("api-key-only still blocks API-key usage over the cap", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    const r = await checkAgentUsageLimit("u", { workspaceId: "w" }) // default provider: anthropic API key
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.reason).toMatch(/spend limit/)
    expect(mockResolveWorkspaceModel).not.toHaveBeenCalled()
  })

  it("api-key-only still blocks Bedrock and the AI Gateway harness", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    process.env.AGENT_MODEL_PROVIDER = "bedrock"
    expect((await checkAgentUsageLimit("u", { workspaceId: "w" })).allowed).toBe(false)
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    process.env.AGENT_HARNESS = "opencode"
    expect((await checkAgentUsageLimit("u", { workspaceId: "w" })).allowed).toBe(false)
  })

  it("api-key-only skips the dollar cap on the subscription provider", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    mockResolveWorkspaceModel.mockResolvedValue({ ok: true, provider: "claude-subscription", credentialSource: "claude-subscription" })
    expect(await checkAgentUsageLimit("u", { workspaceId: "w" })).toEqual({ allowed: true })
    expect(await checkAgentUsageLimit("u")).toEqual({ allowed: true }) // no workspace: platform credential
  })

  it("api-key-only still caps a workspace that brings its own API key on a subscription deployment", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    mockResolveWorkspaceModel.mockResolvedValue({ ok: true, provider: "anthropic", credentialSource: "workspace-api-key" })
    expect((await checkAgentUsageLimit("u", { workspaceId: "w" })).allowed).toBe(false)
  })

  it("off never applies the dollar cap, but the turn cap still applies", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "off"
    expect(await checkAgentUsageLimit("u")).toEqual({ allowed: true })
    process.env.AGENT_MAX_TURNS_PER_DAY = "4"
    const r = await checkAgentUsageLimit("u")
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.reason).toMatch(/turn limit/)
  })

  it("api-key-only keeps the turn cap on the subscription", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    process.env.AGENT_MAX_TURNS_PER_DAY = "4"
    expect((await checkAgentUsageLimit("u")).allowed).toBe(false)
  })

  it("remainingAgentSpendUsd keeps the full allowance where the cap does not apply, so subagents are not switched off", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 4 }, _sum: { costUsd: 50 } })
    expect(await remainingAgentSpendUsd("u")).toBe(10)
    process.env.AGENT_MODEL_PROVIDER = "anthropic"
    expect(await remainingAgentSpendUsd("u")).toBe(0)
  })
})

describe("capFraction (work an agent starts on its own stops short of the cap)", () => {
  it("is the whole cap by default and for out-of-range values", async () => {
    process.env.AGENT_MAX_TURNS_PER_DAY = "10"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 9 }, _sum: { costUsd: 0 } })
    for (const capFraction of [undefined, 1, 0, -1, 2, Number.NaN]) {
      expect((await checkAgentUsageLimit("u", { capFraction })).allowed, String(capFraction)).toBe(true)
    }
  })

  it("blocks on the turn count once the fraction of the cap is used, with a message that says why", async () => {
    process.env.AGENT_MAX_TURNS_PER_DAY = "10"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 8 }, _sum: { costUsd: 0 } })
    expect((await checkAgentUsageLimit("u", { capFraction: 0.9 })).allowed).toBe(true)
    const result = await checkAgentUsageLimit("u", { capFraction: 0.8 })
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/Agent-started work stops at 80% of the daily agent turn limit \(10\/day\)/)
    expect((await checkAgentUsageLimit("u")).allowed).toBe(true) // the same usage is fine for a person's own turn
  })

  it("blocks on spend once the fraction of the dollar cap is used, but not when the dollar cap does not apply", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 1 }, _sum: { costUsd: 8.5 } })
    const result = await checkAgentUsageLimit("u", { capFraction: 0.8 })
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/80% of the daily agent spend limit \(\$10\/day\)/)
    expect((await checkAgentUsageLimit("u")).allowed).toBe(true)
    process.env.AGENT_SPEND_CAP_MODE = "off"
    expect((await checkAgentUsageLimit("u", { capFraction: 0.8 })).allowed).toBe(true)
  })

  it("under api-key-only a workspace's own API key is still capped (the spawn path passes its workspace)", async () => {
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    mockAgentMessage.aggregate.mockResolvedValue({ _count: { _all: 1 }, _sum: { costUsd: 9 } })
    mockResolveWorkspaceModel.mockResolvedValue({ ok: true, provider: "anthropic", credentialSource: "workspace-api-key" })
    expect((await checkAgentUsageLimit("u", { workspaceId: "w", capFraction: 0.8 })).allowed).toBe(false)
    // Without the workspace the platform subscription is assumed and the dollar cap is skipped: why the spawn path must pass it.
    expect((await checkAgentUsageLimit("u", { capFraction: 0.8 })).allowed).toBe(true)
  })
})
