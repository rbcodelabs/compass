/**
 * Deployment configuration for start_agent_thread: the flag, the allowlist and every cap, resolved from env in ONE place so the
 * defaults and the hard ceilings can be read, and tested, at once.
 *
 * Fails closed in every direction:
 *   - the feature is OFF unless AGENT_THREAD_SPAWN_ENABLED is exactly "1" or "true";
 *   - an empty or unparseable allowlist allows NO agent (enabling the flag alone starts nothing);
 *   - a cap that is unset, blank, non-numeric, zero or negative falls back to its (conservative) default, and a value above the
 *     ceiling is clamped DOWN to the ceiling, so a typo or a hostile env value can never loosen a limit past what the code allows.
 *
 * The defaults are deliberately tight: started threads cannot start threads (depth 1), 3 per run, 5 per tree, 20 per person per
 * day, and agent-started work stops at 80% of the person's daily turn and spend allowance so it can never use the last of it.
 */

export const SPAWN_FLAG_ENV = "AGENT_THREAD_SPAWN_ENABLED"
export const SPAWN_AGENTS_ENV = "AGENT_THREAD_SPAWN_AGENT_IDS"
export const SPAWN_MAX_DEPTH_ENV = "AGENT_THREAD_SPAWN_MAX_DEPTH"
export const SPAWN_MAX_PER_RUN_ENV = "AGENT_THREAD_SPAWN_MAX_PER_RUN"
export const SPAWN_MAX_PER_TREE_ENV = "AGENT_THREAD_SPAWN_MAX_PER_TREE"
export const SPAWN_MAX_PER_DAY_ENV = "AGENT_THREAD_SPAWN_MAX_PER_DAY"
export const SPAWN_USAGE_FRACTION_ENV = "AGENT_THREAD_SPAWN_USAGE_FRACTION"

/** default = what an unset env gives; ceiling = the most any env value can raise it to. */
export const SPAWN_BOUNDS = {
  /** A thread at this depth (root = 0) may not start threads. 1 = only a root thread may start threads; started threads may not. */
  maxDepth: { default: 1, ceiling: 3 },
  perRun: { default: 3, ceiling: 10 },
  perTree: { default: 5, ceiling: 25 },
  /** Threads one person's agents may start in a workspace in the trailing 24 hours. */
  perDay: { default: 20, ceiling: 200 },
  /** Share of the person's daily turn/spend allowance that agent-started threads may begin under. */
  usageFraction: { default: 0.8, floor: 0.1, ceiling: 1 },
} as const

export type SpawnConfig = {
  enabled: boolean
  /** Agents that may call start_agent_thread AND that may be started by it. Lowercase UUIDs. Empty = nobody. */
  allowedAgentIds: ReadonlySet<string>
  maxDepth: number
  maxPerRun: number
  maxPerTree: number
  maxPerDay: number
  usageFraction: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type Env = Record<string, string | undefined>

function wholeNumber(raw: string | undefined, bounds: { default: number; ceiling: number }): number {
  if (typeof raw !== "string" || raw.trim() === "") return bounds.default
  const value = Number(raw.trim())
  if (!Number.isInteger(value) || value < 1) return bounds.default
  return Math.min(bounds.ceiling, value)
}

function fraction(raw: string | undefined): number {
  const { default: fallback, floor, ceiling } = SPAWN_BOUNDS.usageFraction
  if (typeof raw !== "string" || raw.trim() === "") return fallback
  const value = Number(raw.trim())
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.min(ceiling, Math.max(floor, value))
}

/** Comma, space or newline separated agent ids. Anything that is not a UUID is dropped (never matched loosely). */
export function parseAgentIdAllowlist(raw: string | undefined | null): Set<string> {
  const out = new Set<string>()
  if (typeof raw !== "string") return out
  for (const part of raw.split(/[\s,]+/)) {
    const id = part.trim().toLowerCase()
    if (UUID.test(id)) out.add(id)
  }
  return out
}

export function spawnEnabled(env: Env = process.env): boolean {
  const raw = env[SPAWN_FLAG_ENV]
  if (typeof raw !== "string") return false
  const value = raw.trim().toLowerCase()
  return value === "1" || value === "true"
}

export function resolveSpawnConfig(env: Env = process.env): SpawnConfig {
  return {
    enabled: spawnEnabled(env),
    allowedAgentIds: parseAgentIdAllowlist(env[SPAWN_AGENTS_ENV]),
    maxDepth: wholeNumber(env[SPAWN_MAX_DEPTH_ENV], SPAWN_BOUNDS.maxDepth),
    maxPerRun: wholeNumber(env[SPAWN_MAX_PER_RUN_ENV], SPAWN_BOUNDS.perRun),
    maxPerTree: wholeNumber(env[SPAWN_MAX_PER_TREE_ENV], SPAWN_BOUNDS.perTree),
    maxPerDay: wholeNumber(env[SPAWN_MAX_PER_DAY_ENV], SPAWN_BOUNDS.perDay),
    usageFraction: fraction(env[SPAWN_USAGE_FRACTION_ENV]),
  }
}

export function agentIsAllowlisted(config: Pick<SpawnConfig, "allowedAgentIds">, agentId: string | null | undefined): boolean {
  return !!agentId && config.allowedAgentIds.has(agentId.toLowerCase())
}
