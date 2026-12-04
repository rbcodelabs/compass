import { afterEach, describe, expect, it, vi } from "vitest"
import {
  formatTurnTimeoutMessage,
  normalizeTerminalErrorPayload,
  parseTurnTimeoutMs,
  RunReporter,
} from "@/scripts/agent/run-reporter"
import { agentRunOutcomeFromTerminalEvent } from "@/lib/agent-run-callback"

describe("normalizeTerminalErrorPayload", () => {
  it("preserves allowed callback error codes without altering message", () => {
    expect(normalizeTerminalErrorPayload({ message: "paused", code: "AWAITING_USER" })).toEqual({
      message: "paused",
      code: "AWAITING_USER",
    })
    expect(normalizeTerminalErrorPayload({ message: "turn cap", code: "MAX_TURNS" })).toEqual({
      message: "turn cap",
      code: "MAX_TURNS",
    })
    expect(normalizeTerminalErrorPayload({ message: "boom", code: "WORKER_REPORTED" })).toEqual({
      message: "boom",
      code: "WORKER_REPORTED",
    })
  })

  it("maps ACP_ERROR and unknown codes to WORKER_REPORTED while preserving the original code in message", () => {
    const acp = normalizeTerminalErrorPayload({
      message: "Failed to send user message: not_found: trajectory not found",
      code: "ACP_ERROR",
    })
    expect(acp).toEqual({
      code: "WORKER_REPORTED",
      message: "[ACP_ERROR] Failed to send user message: not_found: trajectory not found",
    })
    // Must pass the strict callback schema in lib/agent-run-callback.ts without widening it.
    expect(agentRunOutcomeFromTerminalEvent({ type: "error", payload: acp })).toEqual({
      status: "FAILED",
      error: "[ACP_ERROR] Failed to send user message: not_found: trajectory not found",
      errorCode: "WORKER_REPORTED",
      usage: null,
    })

    // Already prefixed with AUTH_REQUIRED: — do not double-prefix.
    const auth = normalizeTerminalErrorPayload({
      message: "AUTH_REQUIRED: antigravity subscription authentication is missing or expired.",
      code: "AUTH_REQUIRED",
    })
    expect(auth).toEqual({
      code: "WORKER_REPORTED",
      message: "AUTH_REQUIRED: antigravity subscription authentication is missing or expired.",
    })
    expect(agentRunOutcomeFromTerminalEvent({ type: "error", payload: auth }).status).toBe("FAILED")

    // Arbitrary unknown code + oversized message (>4000 chars) is normalized and clamped.
    const huge = normalizeTerminalErrorPayload({
      message: "x".repeat(5_000),
      code: "SOMETHING_UNEXPECTED",
    })
    expect(huge.code).toBe("WORKER_REPORTED")
    expect(String(huge.message).startsWith("[SOMETHING_UNEXPECTED] ")).toBe(true)
    expect(String(huge.message).length).toBe(4_000)
    expect(agentRunOutcomeFromTerminalEvent({ type: "error", payload: huge }).status).toBe("FAILED")
  })
})

describe("RunReporter.finish", () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it("flushes queued non-terminal events first and normalizes non-enumerated error codes before posting", async () => {
    const calls: Array<{ url: string; body: { events: Array<{ seq: number; type: string; payload: Record<string, unknown> }> } }> = []
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as {
          events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>
        },
      })
      return new Response(JSON.stringify({ status: "RUNNING" }), { status: 200 })
    }) as unknown as typeof fetch

    const notes: string[] = []
    const reporter = new RunReporter("http://localhost/events", "http://localhost/hb", {}, 15_000, (m) => notes.push(m))
    reporter.enqueue("status", { phase: "running" })

    const delivered = await reporter.finish("error", { message: "trajectory missing", code: "ACP_ERROR" })
    expect(delivered).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.body.events).toEqual([{ seq: 1, type: "status", payload: { phase: "running" } }])
    expect(calls[1]!.body.events).toEqual([
      {
        seq: 2,
        type: "error",
        payload: { message: "[ACP_ERROR] trajectory missing", code: "WORKER_REPORTED" },
      },
    ])
  })

  it("sends a minimal WORKER_REPORTED fallback when the server refuses a terminal callback with 400", async () => {
    const bodies: Array<{ events: Array<{ seq: number; type: string; payload: Record<string, unknown> }> }> = []
    let attempt = 0
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      attempt += 1
      bodies.push(JSON.parse(String(init?.body ?? "{}")))
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: "Invalid callback body" }), { status: 400 })
      }
      return new Response(JSON.stringify({ status: "FAILED" }), { status: 200 })
    }) as unknown as typeof fetch

    const notes: string[] = []
    const reporter = new RunReporter("http://localhost/events", "http://localhost/hb", {}, 15_000, (m) => notes.push(m))

    const delivered = await reporter.finish("result", { text: "bad payload" })
    expect(delivered).toBe(true)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]!.events[0]!.type).toBe("result")
    expect(bodies[1]!.events[0]!.type).toBe("error")
    expect(bodies[1]!.events[0]!.payload.code).toBe("WORKER_REPORTED")
    expect(String(bodies[1]!.events[0]!.payload.message)).toContain("terminal result callback was refused")
    expect(notes.some((n) => n.includes("sending minimal WORKER_REPORTED fallback"))).toBe(true)
  })

  it("returns false and logs to stderr if both terminal callback and minimal fallback are refused", async () => {
    globalThis.fetch = vi.fn(async () => new Response("bad request", { status: 400 })) as unknown as typeof fetch

    const notes: string[] = []
    const reporter = new RunReporter("http://localhost/events", "http://localhost/hb", {}, 15_000, (m) => notes.push(m))

    const delivered = await reporter.finish("error", { message: "boom", code: "WORKER_REPORTED" })
    expect(delivered).toBe(false)
    expect(notes.some((n) => n.includes("failed to deliver terminal error callback"))).toBe(true)
  })

  it("keeps sending periodic heartbeats throughout a long silent turn (> 4 minutes)", async () => {
    vi.useFakeTimers()
    try {
      let heartbeats = 0
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        if (String(url).endsWith("/hb")) heartbeats += 1
        return new Response(JSON.stringify({ status: "RUNNING" }), { status: 200 })
      }) as unknown as typeof fetch

      const reporter = new RunReporter("http://localhost/events", "http://localhost/hb", {}, 15_000, () => {})
      reporter.start()

      // Advance 5 minutes with no agent events emitted.
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(heartbeats).toBe(20)

      await reporter.finish("result", { text: "done" })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("parseTurnTimeoutMs & formatTurnTimeoutMessage", () => {
  it("parses valid positive AGENT_TURN_TIMEOUT_MS values and falls back otherwise", () => {
    expect(parseTurnTimeoutMs("3570000", 240_000)).toBe(3_570_000)
    expect(parseTurnTimeoutMs("90000.9", 240_000)).toBe(90_000)
    expect(parseTurnTimeoutMs(undefined, 240_000)).toBe(240_000)
    expect(parseTurnTimeoutMs("", 240_000)).toBe(240_000)
    expect(parseTurnTimeoutMs("0", 240_000)).toBe(240_000)
    expect(parseTurnTimeoutMs("-100", 240_000)).toBe(240_000)
    expect(parseTurnTimeoutMs("not-a-number", 240_000)).toBe(240_000)
  })

  it("formats clear user-visible timeout messages for minutes and seconds", () => {
    expect(formatTurnTimeoutMessage(3_570_000)).toBe(
      "This turn timed out after 60 minutes. Send a follow-up message to continue.",
    )
    expect(formatTurnTimeoutMessage(240_000)).toBe(
      "This turn timed out after 4 minutes. Send a follow-up message to continue.",
    )
    expect(formatTurnTimeoutMessage(60_000)).toBe(
      "This turn timed out after 1 minute. Send a follow-up message to continue.",
    )
    expect(formatTurnTimeoutMessage(30_000)).toBe(
      "This turn timed out after 30 seconds. Send a follow-up message to continue.",
    )
  })
})
