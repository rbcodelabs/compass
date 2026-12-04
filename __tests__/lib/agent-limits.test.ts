import { describe, it, expect, vi, beforeEach } from "vitest"

const mockAgentMessage = { findMany: vi.fn() }
vi.mock("@/lib/db", () => ({ default: () => ({ agentMessage: mockAgentMessage }) }))

const mockResolveWorkspaceModel = vi.fn()
vi.mock("@/lib/workspace-anthropic-key", () => ({ resolveWorkspaceAgentModel: (...a: unknown[]) => mockResolveWorkspaceModel(...a) }))

import { checkAgentUsageLimit, incrementalSpend, remainingAgentSpendUsd, resolveSpendCapMode, spendCapApplies } from "@/lib/agent-limits"

/**
 * Make the user's trailing usage `turns` assistant turns costing `cost` in total. The first turn carries the whole running total,
 * which the limit reads as that much new spend (nothing before the window).
 */
function usage(turns: number, cost: number) {
  const mine = Array.from({ length: turns }, (_, i) => ({ id: `m${i}`, conversationId: "c1" }))
  const window = turns === 0 ? [] : [{ id: "m0", conversationId: "c1", costUsd: cost }]
  mockAgentMessage.findMany.mockImplementation(({ where }: { where: { OR?: unknown; conversation?: unknown; createdAt?: { lt?: Date } } }) =>
    Promise.resolve(where.createdAt?.lt ? [] : where.OR || where.conversation ? mine : window))
}

/** Queue the three findMany calls: the user's turns, every turn in those conversations, the pre-window baselines. */
function seed(opts: { mine: Array<{ id: string; conversationId: string }>; window?: Array<{ id: string; conversationId: string; costUsd: number | null }>; before?: Array<{ conversationId: string; costUsd: number | null }> }) {
  mockAgentMessage.findMany
    .mockResolvedValueOnce(opts.mine)
    .mockResolvedValueOnce(opts.window ?? [])
    .mockResolvedValueOnce(opts.before ?? [])
}
const turn = (id: string, conversationId = "c1") => ({ id, conversationId })

describe("incrementalSpend", () => {
  const counted = (...costs: Array<number | null>) => costs.map((cost) => ({ cost, counted: true }))

  it("turns a running total into per-turn cost", () => {
    // Three turns of $1 each are stored as 1, 2, 3: the spend is 3, not 6.
    expect(incrementalSpend(counted(1, 2, 3))).toBeCloseTo(3)
  })

  it("starts from the total the conversation had before the window", () => {
    expect(incrementalSpend(counted(10.5, 11), 10)).toBeCloseTo(1)
  })

  it("treats a total that drops as a new session, all of it new spend", () => {
    expect(incrementalSpend(counted(4, 6, 0.5, 1))).toBeCloseTo(7)
  })

  it("ignores turns with no cost without losing the running total", () => {
    expect(incrementalSpend(counted(2, null, 5))).toBeCloseTo(5)
  })

  it("moves the running total on another person's turn without charging it to this person", () => {
    const samples = [
      { cost: 1, counted: true },
      { cost: 9, counted: false },
      { cost: 10, counted: true },
    ]
    expect(incrementalSpend(samples)).toBeCloseTo(2)
  })

  it("ignores zero-cost failed/canceled turns without resetting the running total", () => {
    // Resumed session: $5, then a failed turn writes $0, then the next resumed turn reports $5.50.
    // Must not double-count the prior $5.
    expect(incrementalSpend(counted(5, 0, 5.5))).toBeCloseTo(5.5)
    // And if a new session actually started after the $0 turn, a lower positive total still counts in full.
    expect(incrementalSpend(counted(5, 0, 0.5, 1.2))).toBeCloseTo(6.2)
  })

  it("ignores negative or non-finite samples and sanitizes invalid baselines", () => {
    expect(incrementalSpend(counted(2, -5, Number.NaN, Number.POSITIVE_INFINITY, 3))).toBeCloseTo(3)
    expect(incrementalSpend(counted(1, 2), -10)).toBeCloseTo(2)
    expect(incrementalSpend(counted(1, 2), Number.NaN)).toBeCloseTo(2)
  })

  it("charges $0 when a retried/duplicate turn reports the same running total", () => {
    expect(incrementalSpend(counted(2, 2, 2.75))).toBeCloseTo(2.75)
  })
})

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
    usage(3, 0.5)
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
    // Scoped by user + role + a 24h window.
    const arg = mockAgentMessage.findMany.mock.calls[0][0]
    expect(arg.where.role).toBe("assistant")
    // Charged to whoever asked; rows from before sharing (no author) fall to the owner.
    expect(arg.where.OR).toEqual([{ authorUserId: "user-1" }, { authorUserId: null, conversation: { userId: "user-1" } }])
    expect(arg.where.createdAt.gte).toBeInstanceOf(Date)
  })

  it("does not count a running session total once per turn (regression: a few small turns hit the cap)", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    // 19 turns at ~$0.50 each: stored totals 0.5, 1.0 ... 9.5. Real spend is $9.50, but a SUM of the rows is
    // 0.5 * (1 + 2 + ... + 19) = $95, which would block the user long before the cap.
    const rows = Array.from({ length: 19 }, (_, i) => ({ id: "m" + i, conversationId: "c1", costUsd: (i + 1) * 0.5 }))
    seed({ mine: rows.map((r) => turn(r.id)), window: rows })
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
  })

  it("still blocks once real spend reaches the cap", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "2"
    seed({ mine: [turn("m1"), turn("m2")], window: [{ id: "m1", conversationId: "c1", costUsd: 1 }, { id: "m2", conversationId: "c1", costUsd: 2.5 }] })
    const r = await checkAgentUsageLimit("user-1")
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.reason).toMatch(/spend limit/)
  })

  it("does not charge the window for what a conversation spent before it", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "2"
    seed({ mine: [turn("m1")], window: [{ id: "m1", conversationId: "c1", costUsd: 50.5 }], before: [{ conversationId: "c1", costUsd: 50 }] })
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
  })

  it("adds up spend across conversations", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "3"
    seed({
      mine: [turn("a1", "c1"), turn("b1", "c2")],
      window: [{ id: "a1", conversationId: "c1", costUsd: 1.5 }, { id: "b1", conversationId: "c2", costUsd: 1.5 }],
    })
    expect((await checkAgentUsageLimit("user-1")).allowed).toBe(false)
  })

  it("falls back to the owner-only query before migration 080 is applied", async () => {
    mockAgentMessage.findMany
      .mockRejectedValueOnce(Object.assign(new Error("column missing"), { code: "P2022" }))
      .mockResolvedValueOnce([turn("m1")])
      .mockResolvedValueOnce([{ id: "m1", conversationId: "c1", costUsd: 0.1 }])
      .mockResolvedValueOnce([])
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
    expect(mockAgentMessage.findMany.mock.calls[1][0].where.conversation).toEqual({ userId: "user-1" })
  })

  it("does not swallow other database errors", async () => {
    mockAgentMessage.findMany.mockRejectedValue(new Error("connection reset"))
    await expect(checkAgentUsageLimit("user-1")).rejects.toThrow("connection reset")
  })

  it("blocks when the turn count cap is reached", async () => {
    process.env.AGENT_MAX_TURNS_PER_DAY = "5"
    usage(5, 0.1)
    const r = await checkAgentUsageLimit("user-1")
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.reason).toMatch(/turn limit/)
  })

  it("blocks when the cost cap is reached", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "2"
    usage(4, 2.5)
    const r = await checkAgentUsageLimit("user-1")
    expect(r.allowed).toBe(false)
    if (!r.allowed) expect(r.reason).toMatch(/spend limit/)
  })

  it("treats a null cost sum as zero", async () => {
    usage(0, 0)
    expect(await checkAgentUsageLimit("user-1")).toEqual({ allowed: true })
  })
})

describe("remainingAgentSpendUsd", () => {
  it("is the daily allowance minus the trailing spend, from the same usage the limit reads", async () => {
    usage(3, 4)
    expect(await remainingAgentSpendUsd("user-1")).toBe(6)
    expect(mockAgentMessage.findMany.mock.calls[0][0].where.OR).toEqual([{ authorUserId: "user-1" }, { authorUserId: null, conversation: { userId: "user-1" } }])
  })

  it("honours AGENT_MAX_COST_USD_PER_DAY and never goes negative", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "2"
    usage(3, 5)
    expect(await remainingAgentSpendUsd("user-1")).toBe(0)
    usage(0, 0)
    expect(await remainingAgentSpendUsd("user-1")).toBe(2)
  })

  it("throws on a database error so the caller can fail closed", async () => {
    mockAgentMessage.findMany.mockRejectedValue(new Error("connection reset"))
    await expect(remainingAgentSpendUsd("user-1")).rejects.toThrow("connection reset")
  })
})

describe("AGENT_SPEND_CAP_MODE", () => {
  const overCap = () => usage(4, 50)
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
    usage(4, 50)
    expect(await remainingAgentSpendUsd("u")).toBe(10)
    process.env.AGENT_MODEL_PROVIDER = "anthropic"
    expect(await remainingAgentSpendUsd("u")).toBe(0)
  })
})

describe("capFraction (work an agent starts on its own stops short of the cap)", () => {
  it("is the whole cap by default and for out-of-range values", async () => {
    process.env.AGENT_MAX_TURNS_PER_DAY = "10"
    usage(9, 0)
    for (const capFraction of [undefined, 1, 0, -1, 2, Number.NaN]) {
      expect((await checkAgentUsageLimit("u", { capFraction })).allowed, String(capFraction)).toBe(true)
    }
  })

  it("blocks on the turn count once the fraction of the cap is used, with a message that says why", async () => {
    process.env.AGENT_MAX_TURNS_PER_DAY = "10"
    usage(8, 0)
    expect((await checkAgentUsageLimit("u", { capFraction: 0.9 })).allowed).toBe(true)
    const result = await checkAgentUsageLimit("u", { capFraction: 0.8 })
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/Agent-started work stops at 80% of the daily agent turn limit \(10\/day\)/)
    expect((await checkAgentUsageLimit("u")).allowed).toBe(true) // the same usage is fine for a person's own turn
  })

  it("blocks on spend once the fraction of the dollar cap is used, but not when the dollar cap does not apply", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    usage(1, 8.5)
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
    usage(1, 9)
    mockResolveWorkspaceModel.mockResolvedValue({ ok: true, provider: "anthropic", credentialSource: "workspace-api-key" })
    expect((await checkAgentUsageLimit("u", { workspaceId: "w", capFraction: 0.8 })).allowed).toBe(false)
    // Without the workspace the platform subscription is assumed and the dollar cap is skipped: why the spawn path must pass it.
    expect((await checkAgentUsageLimit("u", { capFraction: 0.8 })).allowed).toBe(true)
  })

  it("applies capFraction to real incremental spend, not naive summed totals", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    // Running totals 2.5, 5.0, 7.5: naive sum is $15 (> 80% of $10), real spend is $7.50 (< $8.00).
    const rows = [
      { id: "m1", conversationId: "c1", costUsd: 2.5 },
      { id: "m2", conversationId: "c1", costUsd: 5.0 },
      { id: "m3", conversationId: "c1", costUsd: 7.5 },
    ]
    seed({ mine: rows.map((r) => turn(r.id)), window: rows })
    expect((await checkAgentUsageLimit("u", { capFraction: 0.8 })).allowed).toBe(true)
    // One more $0.75 turn takes real spend to $8.25 (>= $8.00) and blocks.
    const rowsOver = [...rows, { id: "m4", conversationId: "c1", costUsd: 8.25 }]
    seed({ mine: rowsOver.map((r) => turn(r.id)), window: rowsOver })
    expect((await checkAgentUsageLimit("u", { capFraction: 0.8 })).allowed).toBe(false)
  })
})
