/**
 * In-process agent-run sweeper for hosts that have no Vercel Cron.
 *
 * `sweepAgentRuns` is the only thing that finalizes a run whose worker died, and on Vercel it is invoked by
 * `/api/cron/agent-run-sweeper`. A self-hosted deployment has no cron and no `CRON_SECRET`, so a run orphaned by an
 * app restart stayed QUEUED/RUNNING forever and `createAgentRun` kept answering RUN_IN_FLIGHT for its conversation.
 * `instrumentation.ts` starts this loop once per server process instead.
 *
 * Not started on Vercel (the cron route already owns the job, and serverless instances are too short-lived for a
 * timer to be reliable), and `COMPASS_DISABLE_AGENT_RUN_SWEEPER=1` opts out, e.g. when an operator runs their own
 * scheduler against the route. Several app instances may each run a loop: finalizing is a conditional update, so a
 * concurrent sweep is harmless.
 */

export const AGENT_RUN_SWEEPER_INTERVAL_MS = 60_000
/** Long enough that boot (and a possible migration step) is out of the way, short enough that a restart heals promptly. */
export const AGENT_RUN_SWEEPER_INITIAL_DELAY_MS = 10_000
const SWEEP_LIMIT = 25

type EnvSource = Record<string, string | undefined>

/** One loop per process, shared across module instances (Next may evaluate this module more than once). */
const STATE_KEY = Symbol.for("compass.agentRunSweeperLoop")
type GlobalWithState = typeof globalThis & { [STATE_KEY]?: { stop: () => void } }

export function agentRunSweeperEnabled(env: EnvSource = process.env): boolean {
  if (env.VERCEL || env.VERCEL_ENV) return false
  return !/^(1|true|yes|on)$/i.test(env.COMPASS_DISABLE_AGENT_RUN_SWEEPER?.trim() ?? "")
}

/** One sweep, the same work as the cron route. Throws on a real fault; the loop is what swallows it. */
export async function runAgentRunSweep(): Promise<void> {
  // Imported lazily so registering instrumentation does not pull the database layer into server boot.
  const [{ default: getPrisma }, { agentRunsAvailable, sweepAgentRuns }] = await Promise.all([
    import("@/lib/db"),
    import("@/lib/agent-runs"),
  ])
  const prisma = getPrisma()
  // Before migration 069 the tables do not exist; skipping quietly beats logging an error every minute.
  if (!(await agentRunsAvailable(prisma))) return
  const result = await sweepAgentRuns({ prisma, limit: SWEEP_LIMIT })
  if (result.swept.length > 0 || result.failed.length > 0) {
    console.warn("[agent-run-sweeper]", {
      examined: result.examined,
      swept: result.swept,
      failed: result.failed,
      truncated: result.truncated,
    })
  }
}

/** Returns a stop function, or null when disabled or already running in this process. */
export function startAgentRunSweeper({
  env = process.env,
  sweep = runAgentRunSweep,
  intervalMs = AGENT_RUN_SWEEPER_INTERVAL_MS,
  initialDelayMs = AGENT_RUN_SWEEPER_INITIAL_DELAY_MS,
  log = (message: string) => console.error(message),
}: {
  env?: EnvSource
  sweep?: () => Promise<unknown> | unknown
  intervalMs?: number
  initialDelayMs?: number
  log?: (message: string) => void
} = {}): (() => void) | null {
  if (!agentRunSweeperEnabled(env)) return null
  const holder = globalThis as GlobalWithState
  if (holder[STATE_KEY]) return null

  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await sweep()
    } catch (error) {
      log(`[agent-run-sweeper] sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      running = false
    }
  }

  const initial = setTimeout(tick, initialDelayMs)
  const interval = setInterval(tick, intervalMs)
  // The loop must never be the reason a process stays alive.
  initial.unref?.()
  interval.unref?.()

  const stop = () => {
    clearTimeout(initial)
    clearInterval(interval)
    if (holder[STATE_KEY]?.stop === stop) delete holder[STATE_KEY]
  }
  holder[STATE_KEY] = { stop }
  return stop
}
