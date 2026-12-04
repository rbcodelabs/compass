import { describe, expect, it } from "vitest"
import { agentRunOutcomeFromTerminalEvent } from "@/lib/agent-run-callback"

describe("agentRunOutcomeFromTerminalEvent", () => {
  it("a result succeeds the run with its text and usage", () => {
    expect(agentRunOutcomeFromTerminalEvent({ type: "result", payload: { text: "done", usage: { numTurns: 2 } } })).toMatchObject({ status: "SUCCEEDED", text: "done", usage: { numTurns: 2 } })
    expect(agentRunOutcomeFromTerminalEvent({ type: "result", payload: { text: "done" } }).usage).toBeNull()
  })

  it("an error fails the run, defaulting the message", () => {
    expect(agentRunOutcomeFromTerminalEvent({ type: "error", payload: { message: "boom" } })).toMatchObject({ status: "FAILED", error: "boom", errorCode: "WORKER_REPORTED" })
    expect(agentRunOutcomeFromTerminalEvent({ type: "error" })).toMatchObject({ status: "FAILED", error: "The agent reported an error." })
  })

  it("AWAITING_USER pauses the run instead of failing it", () => {
    expect(agentRunOutcomeFromTerminalEvent({ type: "error", payload: { code: "AWAITING_USER", message: "q?" } })).toMatchObject({ status: "INTERRUPTED", errorCode: "AWAITING_USER", error: "q?" })
  })

  it("MAX_TURNS pauses the run instead of failing it, same as AWAITING_USER", () => {
    expect(agentRunOutcomeFromTerminalEvent({ type: "error", payload: { code: "MAX_TURNS", message: "ran out of turns" } })).toMatchObject({ status: "INTERRUPTED", errorCode: "MAX_TURNS", error: "ran out of turns" })
    // Defaults when the worker omitted a message.
    expect(agentRunOutcomeFromTerminalEvent({ type: "error", payload: { code: "MAX_TURNS" } }).error).toContain("Ran out of turns")
  })

  it("throws on a malformed result payload", () => {
    expect(() => agentRunOutcomeFromTerminalEvent({ type: "result", payload: { text: 5 } })).toThrow()
  })
})
