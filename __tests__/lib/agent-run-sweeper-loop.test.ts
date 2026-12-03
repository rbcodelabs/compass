import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  agentRunSweeperEnabled,
  AGENT_RUN_SWEEPER_INTERVAL_MS,
  AGENT_RUN_SWEEPER_INITIAL_DELAY_MS,
  startAgentRunSweeper,
} from "@/lib/agent-run-sweeper-loop"

describe("agentRunSweeperEnabled", () => {
  it("is on for a plain self-hosted process", () => {
    expect(agentRunSweeperEnabled({})).toBe(true)
  })

  it("is off on Vercel, where the cron route already runs the sweep", () => {
    expect(agentRunSweeperEnabled({ VERCEL: "1" })).toBe(false)
    expect(agentRunSweeperEnabled({ VERCEL_ENV: "production" })).toBe(false)
  })

  it.each(["1", "true", "TRUE", "yes", "on"])("is off when COMPASS_DISABLE_AGENT_RUN_SWEEPER=%s", (value) => {
    expect(agentRunSweeperEnabled({ COMPASS_DISABLE_AGENT_RUN_SWEEPER: value })).toBe(false)
  })

  it.each(["", "0", "false"])("stays on when COMPASS_DISABLE_AGENT_RUN_SWEEPER=%j", (value) => {
    expect(agentRunSweeperEnabled({ COMPASS_DISABLE_AGENT_RUN_SWEEPER: value })).toBe(true)
  })
})

describe("startAgentRunSweeper", () => {
  const stops: Array<(() => void) | null> = []
  const start = (options: Parameters<typeof startAgentRunSweeper>[0]) => {
    const stop = startAgentRunSweeper(options)
    stops.push(stop)
    return stop
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    for (const stop of stops.splice(0)) stop?.()
    vi.useRealTimers()
  })

  it("sweeps once shortly after boot, then on every interval", async () => {
    const sweep = vi.fn().mockResolvedValue(undefined)
    start({ env: {}, sweep })

    expect(sweep).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(AGENT_RUN_SWEEPER_INITIAL_DELAY_MS)
    expect(sweep).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(AGENT_RUN_SWEEPER_INTERVAL_MS)
    expect(sweep).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(AGENT_RUN_SWEEPER_INTERVAL_MS)
    expect(sweep).toHaveBeenCalledTimes(3)
  })

  it("never overlaps itself: a slow sweep makes the next tick a no-op", async () => {
    let release!: () => void
    const sweep = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    start({ env: {}, sweep, initialDelayMs: 1000, intervalMs: 1000 })

    await vi.advanceTimersByTimeAsync(1000)
    expect(sweep).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000) // five ticks while the first is still running
    expect(sweep).toHaveBeenCalledTimes(1)

    release()
    await vi.advanceTimersByTimeAsync(1000)
    expect(sweep).toHaveBeenCalledTimes(2)
  })

  it("refuses a second start in the same process", async () => {
    const sweep = vi.fn().mockResolvedValue(undefined)
    const first = start({ env: {}, sweep, initialDelayMs: 1000, intervalMs: 1000 })
    const second = start({ env: {}, sweep, initialDelayMs: 1000, intervalMs: 1000 })

    expect(first).toBeTypeOf("function")
    expect(second).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    expect(sweep).toHaveBeenCalledTimes(1)
  })

  it("can be started again after it is stopped", () => {
    const sweep = vi.fn().mockResolvedValue(undefined)
    start({ env: {}, sweep })?.()
    expect(start({ env: {}, sweep })).toBeTypeOf("function")
  })

  it("does not start on Vercel or when opted out", async () => {
    const sweep = vi.fn().mockResolvedValue(undefined)
    expect(start({ env: { VERCEL: "1" }, sweep })).toBeNull()
    expect(start({ env: { COMPASS_DISABLE_AGENT_RUN_SWEEPER: "1" }, sweep })).toBeNull()
    await vi.advanceTimersByTimeAsync(AGENT_RUN_SWEEPER_INTERVAL_MS * 2)
    expect(sweep).not.toHaveBeenCalled()
  })

  it("swallows a failing sweep, logs it, and keeps ticking", async () => {
    const sweep = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue(undefined)
    const log = vi.fn()
    start({ env: {}, sweep, log, initialDelayMs: 1000, intervalMs: 1000 })

    await vi.advanceTimersByTimeAsync(1000)
    expect(log).toHaveBeenCalledWith(expect.stringContaining("db down"))
    await vi.advanceTimersByTimeAsync(1000)
    expect(sweep).toHaveBeenCalledTimes(2)
  })

  it("swallows a synchronous throw from the sweep", async () => {
    const sweep = vi.fn(() => { throw new Error("boom") })
    start({ env: {}, sweep, log: vi.fn(), initialDelayMs: 1000, intervalMs: 1000 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(sweep).toHaveBeenCalledTimes(2)
  })

  it("stops ticking once stopped", async () => {
    const sweep = vi.fn().mockResolvedValue(undefined)
    const stop = start({ env: {}, sweep, initialDelayMs: 1000, intervalMs: 1000 })
    await vi.advanceTimersByTimeAsync(1000)
    stop?.()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sweep).toHaveBeenCalledTimes(1)
  })
})

describe("runAgentRunSweep", () => {
  afterEach(() => {
    vi.resetModules()
    vi.doUnmock("@/lib/db")
    vi.doUnmock("@/lib/agent-runs")
  })

  async function load(available: boolean, result: unknown = { examined: 0, swept: [], failed: [], truncated: false }) {
    const sweepAgentRuns = vi.fn().mockResolvedValue(result)
    const agentRunsAvailable = vi.fn().mockResolvedValue(available)
    vi.doMock("@/lib/db", () => ({ default: () => ({ marker: "prisma" }) }))
    vi.doMock("@/lib/agent-runs", () => ({ sweepAgentRuns, agentRunsAvailable }))
    const mod = await import("@/lib/agent-run-sweeper-loop")
    return { run: mod.runAgentRunSweep, sweepAgentRuns, agentRunsAvailable }
  }

  it("skips the sweep when the agent-run tables are not migrated", async () => {
    const { run, sweepAgentRuns } = await load(false)
    await run()
    expect(sweepAgentRuns).not.toHaveBeenCalled()
  })

  it("sweeps with the shared prisma client when the tables exist", async () => {
    const { run, sweepAgentRuns } = await load(true)
    await run()
    expect(sweepAgentRuns).toHaveBeenCalledWith({ prisma: { marker: "prisma" }, limit: 25 })
  })

  it("logs when it force-terminates a run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { run } = await load(true, { examined: 1, swept: [{ runId: "r1", reason: "DEADLINE_EXPIRED" }], failed: [], truncated: false })
    await run()
    expect(warn).toHaveBeenCalledWith("[agent-run-sweeper]", expect.objectContaining({ swept: [{ runId: "r1", reason: "DEADLINE_EXPIRED" }] }))
    warn.mockRestore()
  })
})
