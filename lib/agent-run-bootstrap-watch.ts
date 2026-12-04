/**
 * Short-window startup watcher for detached agent runs.
 *
 * Detached runs start `node entry.ts` and return immediately while the worker
 * reports progress over `/api/internal/agent/runs/:runId/*`. If the entry
 * script dies before its first callback (bad import, missing module, OOM,
 * malformed bootstrap env), the run would otherwise sit `RUNNING` until the
 * heartbeat sweeper marks it `HEARTBEAT_STALE` (~106s later) with no stderr.
 *
 * Watching `command.wait()` for a brief window inside Next.js `after()` lets us
 * surface immediate crashes within seconds along with bounded stderr, while
 * leaving healthy long-running turns untouched once the window elapses.
 */

import type { AppPrismaClient } from "@/lib/db"
import type { CommandHandle } from "@/lib/sandbox-provider"
import { BoundedStderr } from "@/lib/agent-sandbox-stderr"
import { finalizeAgentRun } from "@/lib/agent-runs"

export const DEFAULT_STARTUP_WATCH_WINDOW_MS = 8_000
export const DEFAULT_STARTUP_LOG_DRAIN_MS = 2_000

export async function watchDetachedRunStartup(opts: {
  prisma: AppPrismaClient
  runId: string
  command: Pick<CommandHandle, "wait" | "logs"> | null | undefined
  windowMs?: number
  logDrainMs?: number
}): Promise<{ failed: boolean; finalized?: boolean; exitCode?: number }> {
  const {
    prisma,
    runId,
    command,
    windowMs = DEFAULT_STARTUP_WATCH_WINDOW_MS,
    logDrainMs = DEFAULT_STARTUP_LOG_DRAIN_MS,
  } = opts

  if (!command || typeof command.wait !== "function") {
    return { failed: false }
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), windowMs)
  timer.unref?.()

  let result: { exitCode: number }
  try {
    result = await command.wait({ signal: ac.signal })
  } catch (err) {
    if (!ac.signal.aborted) {
      console.warn("[agent-run-bootstrap-watch] wait failed during startup window", {
        runId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return { failed: false }
  } finally {
    clearTimeout(timer)
  }

  if (ac.signal.aborted || result.exitCode === 0) {
    return { failed: false }
  }

  const stderr = new BoundedStderr()
  if (typeof command.logs === "function") {
    try {
      for await (const log of command.logs({ signal: AbortSignal.timeout(logDrainMs) })) {
        if (log.stream === "stderr") {
          stderr.push(log.data)
        }
      }
    } catch {
      // Log drain timeout or provider error must never prevent finalization.
    }
  }

  const error = stderr.toMessage(`Agent process exited immediately with code ${result.exitCode}.`)
  const res = await finalizeAgentRun({
    prisma,
    runId,
    status: "FAILED",
    error,
    errorCode: "RUN_START_FAILED",
  })
  const finalized = Boolean(res?.finalized)

  console.warn("[agent-run-bootstrap-watch] detached run exited during startup", {
    runId,
    exitCode: result.exitCode,
    finalized,
  })

  return { failed: true, finalized, exitCode: result.exitCode }
}
