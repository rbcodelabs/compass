/**
 * Runs once when a Node server instance starts. It validates configuration: on
 * a non-Vercel production host without COMPASS_ENV the process should refuse to
 * start with a clear message, not fail later on the first request that happens
 * to need the environment. It also starts the in-process agent-run sweeper on
 * hosts without Vercel Cron.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return
  const { assertCompassEnvConfigured } = await import("./lib/runtime-env")
  assertCompassEnvConfigured()

  // `next build` loads instrumentation while collecting page data; no timers there.
  if (process.env.NEXT_PHASE === "phase-production-build") return
  try {
    const { startAgentRunSweeper } = await import("./lib/agent-run-sweeper-loop")
    startAgentRunSweeper()
  } catch (error) {
    // A broken sweeper must never keep the app from booting.
    console.error("[agent-run-sweeper] failed to start", error)
  }
}
