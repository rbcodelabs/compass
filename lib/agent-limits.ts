/**
 * Per-user guardrails for agent turns (ADR 0001, Phase 5).
 *
 * A rolling 24h window caps both the number of turns and the total agent spend
 * per user, so a runaway loop or abuse can't rack up unbounded Anthropic cost.
 * Usage is derived from persisted assistant turns (AgentMessage.costUsd, a running per-session total: see incrementalSpend), joined
 * to the user who asked for the turn (`author_user_id`), falling back to the
 * conversation's owner for rows that predate shared conversations and so carry none.
 * In a shared conversation that means each person spends their own allowance, not
 * the owner's.
 *
 * Limits are configurable via env; the defaults are deliberately generous for a
 * single-tenant deploy and easy to tighten later.
 */

import getPrisma, { type AppPrismaClient } from "@/lib/db"
import { LIVE_AGENT_RUN_STATUSES } from "@/lib/agent-run-identity"
import { resolveAgentHarness, type AgentHarness } from "@/lib/agent-harness"
import { resolveProviderName } from "@/lib/agent-model"
import type { AgentCredentialSource } from "@/lib/agent-credential-source"
import { resolveWorkspaceAgentModel } from "@/lib/workspace-anthropic-key"

const WINDOW_MS = 24 * 60 * 60 * 1000

function maxTurnsPerWindow(): number {
  const v = Number(process.env.AGENT_MAX_TURNS_PER_DAY)
  return Number.isFinite(v) && v > 0 ? v : 100
}
function maxCostUsdPerWindow(): number {
  const v = Number(process.env.AGENT_MAX_COST_USD_PER_DAY)
  return Number.isFinite(v) && v > 0 ? v : 10
}

/**
 * AGENT_SPEND_CAP_MODE decides whether the daily dollar cap (AGENT_MAX_COST_USD_PER_DAY) is enforced:
 *
 *   on (default, also unset/blank/unrecognised)  always enforced. Unchanged behaviour; a typo never silently lifts the cap.
 *   api-key-only   enforced only for turns billed per token (platform API key, a workspace's own key, Bedrock, AI Gateway).
 *                  Turns running on the operator's Claude subscription (AGENT_MODEL_PROVIDER=claude-subscription) are exempt:
 *                  a dollar figure means nothing against a flat-rate plan.
 *   off            never enforced.
 *
 * The turn-count cap (AGENT_MAX_TURNS_PER_DAY) is deliberately NOT affected: it bounds runaway loops, not spend.
 */
export type SpendCapMode = "on" | "api-key-only" | "off"

export function resolveSpendCapMode(env: Record<string, string | undefined> = process.env): SpendCapMode {
  const raw = env.AGENT_SPEND_CAP_MODE?.trim().toLowerCase()
  return raw === "off" || raw === "api-key-only" ? raw : "on"
}

/** Is the dollar cap enforced for a turn billed through `source`? `null` (unknown) is treated as billed. */
export function spendCapApplies(mode: SpendCapMode, source: AgentCredentialSource | null): boolean {
  if (mode === "off") return false
  if (mode === "on") return true
  return source !== "claude-subscription" && source !== "acp-subscription"
}

export type UsageLimitOptions = {
  /** The credential the turn will use, when the caller already knows it. */
  credentialSource?: AgentCredentialSource | null
  /** Otherwise, resolve it for this workspace (a workspace's own API key beats the platform subscription). */
  workspaceId?: string
  /** Resolved execution harness for this turn, when already known (defaults to AGENT_HARNESS fallback). */
  harness?: AgentHarness
  env?: Record<string, string | undefined>
  /**
   * Check against this share (0 < f <= 1) of each cap instead of the whole cap. Work that agents start on their own (start_agent_thread)
   * passes a fraction below 1 so it can never use up the last of a person's day. Default 1: the cap itself.
   */
  capFraction?: number
}

async function credentialSourceForCap(prisma: AppPrismaClient, opts: UsageLimitOptions, env: Record<string, string | undefined>): Promise<AgentCredentialSource | null> {
  if (opts.credentialSource !== undefined) return opts.credentialSource
  const harness = opts.harness ?? resolveAgentHarness(env.AGENT_HARNESS)
  if (harness === "antigravity") return "acp-subscription"
  if (harness === "opencode" || harness === "opencode-acp") return "gateway"
  // Only the subscription provider can exempt a turn, so every other deployment skips the workspace-key lookup.
  if (resolveProviderName(env) !== "claude-subscription") return null
  // Without a workspace (e.g. page suggestions) the platform credential is what runs.
  if (!opts.workspaceId) return "claude-subscription"
  // A workspace's own API key beats the platform subscription, and is billed per token.
  const model = await resolveWorkspaceAgentModel(prisma, opts.workspaceId, env)
  return model.ok ? (model.credentialSource ?? "claude-subscription") : null
}

/** Is the dollar cap enforced for this turn? Only api-key-only needs the credential, so the other modes never look it up. */
async function spendCapEnforced(opts: UsageLimitOptions, env: Record<string, string | undefined>): Promise<boolean> {
  const mode = resolveSpendCapMode(env)
  return spendCapApplies(mode, mode === "api-key-only" ? await credentialSourceForCap(getPrisma(), opts, env) : null)
}

export type LimitResult = { allowed: true } | { allowed: false; reason: string }

export type CostSample = { cost: number | null }

/**
 * Spend inside a window from a conversation's chronological cost samples.
 *
 * `AgentMessage.costUsd` is the SDK's `total_cost_usd`, which is a RUNNING total for the resumed session (the SDK
 * continues a resumed session from the total its transcript saved), not the cost of that one turn. Summing the rows
 * therefore counts earlier turns again on every later one, quadratically in conversation length. The cost of a turn is
 * its total minus the previous turn's total.
 *
 * `baseline` is the last total before the window (0 when the window holds the whole conversation). A total that drops
 * means a new session started (a resume fell back, or the transcript was lost), so that row is all new spend.
 * `counted` marks the samples that belong to the person being checked: in a shared conversation another person's
 * turn still moves the running total, but its cost is theirs.
 */
export function incrementalSpend(samples: Array<CostSample & { counted: boolean }>, baseline = 0): number {
  let previous = Number.isFinite(baseline) && baseline > 0 ? baseline : 0
  let spend = 0
  for (const sample of samples) {
    // Null, non-finite, negative, or zero-cost rows (e.g. a failed/canceled/swept turn that reported $0 before any billed
    // call) carry no spend and must not reset `previous` — otherwise the next resumed turn would double-count earlier spend.
    if (sample.cost === null || !Number.isFinite(sample.cost) || sample.cost <= 0) continue
    const delta = sample.cost >= previous ? sample.cost - previous : sample.cost
    previous = sample.cost
    if (sample.counted) spend += delta
  }
  return spend
}

async function spendInWindow(prisma: AppPrismaClient, mine: Array<{ id: string; conversationId: string }>, since: Date): Promise<number> {
  if (mine.length === 0) return 0
  const conversationIds = [...new Set(mine.map((row) => row.conversationId))]
  const mineIds = new Set(mine.map((row) => row.id))
  const [inWindow, before] = await Promise.all([
    // Every assistant turn in those conversations, whoever asked: they all move the running total.
    prisma.agentMessage.findMany({
      where: { role: "assistant", conversationId: { in: conversationIds }, createdAt: { gte: since } },
      select: { id: true, conversationId: true, costUsd: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    // The last positive total each conversation had before the window opened (skipping null/0/negative failed-turn rows).
    prisma.agentMessage.findMany({
      where: { role: "assistant", conversationId: { in: conversationIds }, createdAt: { lt: since }, costUsd: { gt: 0 } },
      select: { conversationId: true, costUsd: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      distinct: ["conversationId"],
    }),
  ])
  const baselines = new Map(before.map((row) => [row.conversationId, row.costUsd ?? 0]))
  const byConversation = new Map<string, Array<CostSample & { counted: boolean }>>()
  for (const row of inWindow) {
    const list = byConversation.get(row.conversationId) ?? []
    list.push({ cost: row.costUsd, counted: mineIds.has(row.id) })
    byConversation.set(row.conversationId, list)
  }
  let total = 0
  for (const [conversationId, samples] of byConversation) total += incrementalSpend(samples, baselines.get(conversationId) ?? 0)
  return total
}

/** Same trailing-24h usage checkAgentUsageLimit reads, shared so the two cannot drift apart. Spend is real spend: see incrementalSpend. */
async function trailingUsage(userId: string): Promise<{ turns: number; cost: number }> {
  const prisma = getPrisma()
  const since = new Date(Date.now() - WINDOW_MS)
  const select = { id: true, conversationId: true } as const
  const mine = await prisma.agentMessage
    .findMany({
      where: {
        role: "assistant",
        createdAt: { gte: since },
        OR: [{ authorUserId: userId }, { authorUserId: null, conversation: { userId } }],
      },
      select,
    })
    .catch((error: unknown) => {
      // Migration 080 not applied yet: the column does not exist, and before it
      // every conversation had exactly one person in it, so the owner query is exact.
      if (!isMissingColumn(error)) throw error
      return prisma.agentMessage.findMany({
        where: { role: "assistant", createdAt: { gte: since }, conversation: { userId } },
        select,
      })
    })
  return { turns: mine.length, cost: await spendInWindow(prisma, mine, since) }
}

/**
 * Check whether `userId` may start another agent turn. Counts this user's
 * assistant turns in the trailing 24h window, and their spend in it (see incrementalSpend).
 */
export async function checkAgentUsageLimit(userId: string, opts: UsageLimitOptions = {}): Promise<LimitResult> {
  const env = opts.env ?? process.env
  const { turns, cost } = await trailingUsage(userId)

  const fraction = opts.capFraction !== undefined && opts.capFraction > 0 && opts.capFraction < 1 ? opts.capFraction : 1
  const turnCap = maxTurnsPerWindow()
  if (turns >= turnCap * fraction) {
    return { allowed: false, reason: fraction < 1 ? `Agent-started work stops at ${Math.round(fraction * 100)}% of the daily agent turn limit (${turnCap}/day), which is reached. Try again tomorrow, or start the work yourself.` : `Daily agent turn limit reached (${turnCap}/day). Try again tomorrow.` }
  }
  const costCap = maxCostUsdPerWindow()
  if (cost >= costCap * fraction && (await spendCapEnforced(opts, env))) {
    return { allowed: false, reason: fraction < 1 ? `Agent-started work stops at ${Math.round(fraction * 100)}% of the daily agent spend limit ($${costCap}/day), which is reached. Try again tomorrow, or start the work yourself.` : `Daily agent spend limit reached ($${costCap}/day). Try again tomorrow.` }
  }
  return { allowed: true }
}

/**
 * What `userId` may still spend in the trailing 24h window (never negative). Used to bound a run's subagent spend (lib/agent-subagents.ts
 * planSubagentRun) by the same allowance checkAgentUsageLimit enforces. THROWS on a database error: the caller treats that as
 * "unknown" and runs without subagents rather than guessing.
 */
export async function remainingAgentSpendUsd(userId: string, opts: UsageLimitOptions = {}): Promise<number> {
  const { cost } = await trailingUsage(userId)
  // Where the dollar cap is not enforced (AGENT_SPEND_CAP_MODE), past spend does not reduce the allowance, or subagents would be
  // switched off the moment the user crossed a cap that no longer applies to them.
  if (!(await spendCapEnforced(opts, opts.env ?? process.env))) return maxCostUsdPerWindow()
  return Math.max(0, maxCostUsdPerWindow() - cost)
}

// ── Per-agent run caps (cloud agents, phase 4) ──────────────────────────────
//
// The per-user guardrail above bounds what one PERSON can spend. A named agent can be started by many people (and by an
// assignment, with no one watching), so it also carries its own caps, counted from agent_runs by agent_id:
//
//   concurrent  runs of this agent that are not terminal (QUEUED or RUNNING)
//   daily       runs of this agent created in the trailing 24 hours, whatever their outcome
//
// Both are configurable per agent by whoever manages it (agents.max_concurrent_runs / max_runs_per_day, migration 102);
// NULL means the default. The built-in agent (no agent id) is not capped here: it stays under the per-user limit.
//
// The check is a read followed by a later write, so two requests at the same instant can both pass it and overshoot by
// the number of racers. That is acceptable for a spend guardrail (the per-user limit above works the same way) and is
// cheaper than serialising run creation; the cap is a ceiling on sustained load, not a hard lock.

export const DEFAULT_AGENT_MAX_CONCURRENT_RUNS = 5
export const DEFAULT_AGENT_MAX_RUNS_PER_DAY = 100
/** What an administrator may configure: positive whole numbers up to these ceilings. */
export const AGENT_CAP_CEILINGS = { maxConcurrentRuns: 50, maxRunsPerDay: 5000 } as const

export type AgentRunCaps = {
  /** Effective values: the configured cap, or the default when none is set (or migration 102 is not applied). */
  maxConcurrentRuns: number
  maxRunsPerDay: number
  /** What is stored; null = using the default. */
  configuredMaxConcurrentRuns: number | null
  configuredMaxRunsPerDay: number | null
}

export type AgentCapKind = "CONCURRENT" | "DAILY"
export type AgentCapResult = { allowed: true } | { allowed: false; cap: AgentCapKind; limit: number; reason: string }

function isMissingColumn(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined
  return code === "P2022" || code === "P2021"
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null
}

/** The agent's effective caps. Tolerates migration 102 being unapplied (both caps are then the defaults). */
export async function getAgentRunCaps(prisma: Pick<AppPrismaClient, "agent">, agentId: string): Promise<AgentRunCaps> {
  let row: { maxConcurrentRuns: number | null; maxRunsPerDay: number | null } | null = null
  try {
    row = await prisma.agent.findFirst({ where: { id: agentId }, select: { maxConcurrentRuns: true, maxRunsPerDay: true } })
  } catch (error) {
    if (!isMissingColumn(error)) throw error
  }
  const configuredMaxConcurrentRuns = positiveInt(row?.maxConcurrentRuns)
  const configuredMaxRunsPerDay = positiveInt(row?.maxRunsPerDay)
  return {
    maxConcurrentRuns: configuredMaxConcurrentRuns ?? DEFAULT_AGENT_MAX_CONCURRENT_RUNS,
    maxRunsPerDay: configuredMaxRunsPerDay ?? DEFAULT_AGENT_MAX_RUNS_PER_DAY,
    configuredMaxConcurrentRuns,
    configuredMaxRunsPerDay,
  }
}

/**
 * The stored caps of several agents, for the settings pages. Tolerates migration 102 being unapplied (every agent then reads as
 * "using the defaults"); only editors are sent these.
 */
export async function loadConfiguredAgentRunCaps(prisma: Pick<AppPrismaClient, "agent">, agentIds: string[]): Promise<Map<string, { maxConcurrentRuns: number | null; maxRunsPerDay: number | null }>> {
  const caps = new Map<string, { maxConcurrentRuns: number | null; maxRunsPerDay: number | null }>();
  if (agentIds.length === 0) return caps;
  try {
    const rows = await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, maxConcurrentRuns: true, maxRunsPerDay: true } });
    for (const row of rows) caps.set(row.id, { maxConcurrentRuns: positiveInt(row.maxConcurrentRuns), maxRunsPerDay: positiveInt(row.maxRunsPerDay) });
  } catch (error) {
    if (!isMissingColumn(error)) throw error;
  }
  return caps;
}

/**
 * Normalises a cap an administrator typed: null/undefined/"" clears it (back to the default); otherwise a whole number from 1 up
 * to the ceiling. Anything else throws, so a hand-edited request cannot store 0, a fraction, a negative or an absurd value.
 */
export function parseAgentCap(value: unknown, kind: keyof typeof AGENT_CAP_CEILINGS): number | null {
  if (value === undefined || value === null || value === "") return null
  const label = kind === "maxConcurrentRuns" ? "Concurrent run limit" : "Daily run limit"
  const ceiling = AGENT_CAP_CEILINGS[kind]
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > ceiling) throw new Error(`${label} must be a whole number from 1 to ${ceiling}`)
  return value
}

/**
 * May `agentId` start another run? Counts only that agent's runs, so one busy agent never uses another's allowance.
 * A run attributed to no agent (agent_id NULL: the built-in assistant, or a database without migration 100) is not counted.
 */
export async function checkAgentRunCaps(prisma: Pick<AppPrismaClient, "agent" | "agentRun">, agentId: string, now: Date = new Date()): Promise<AgentCapResult> {
  const caps = await getAgentRunCaps(prisma, agentId)
  let active: number
  let today: number
  try {
    ;[active, today] = await Promise.all([
      prisma.agentRun.count({ where: { agentId, status: { in: [...LIVE_AGENT_RUN_STATUSES] } } }),
      prisma.agentRun.count({ where: { agentId, createdAt: { gte: new Date(now.getTime() - WINDOW_MS) } } }),
    ])
  } catch (error) {
    // Without migration 100 no run can be attributed to an agent, so there is nothing to count.
    if (!isMissingColumn(error)) throw error
    return { allowed: true }
  }
  if (active >= caps.maxConcurrentRuns) {
    return { allowed: false, cap: "CONCURRENT", limit: caps.maxConcurrentRuns, reason: `This agent already has ${active} runs in progress (limit ${caps.maxConcurrentRuns}). Wait for one to finish, or ask an administrator to raise the limit.` }
  }
  if (today >= caps.maxRunsPerDay) {
    return { allowed: false, cap: "DAILY", limit: caps.maxRunsPerDay, reason: `This agent has reached its daily limit of ${caps.maxRunsPerDay} runs. Try again later, or ask an administrator to raise the limit.` }
  }
  return { allowed: true }
}

/** The 429 body an API route returns when an agent cap refuses a run. */
export function agentCapReachedBody(result: Extract<AgentCapResult, { allowed: false }>) {
  return { error: result.reason, code: "AGENT_CAP_REACHED" as const, cap: result.cap, limit: result.limit }
}
