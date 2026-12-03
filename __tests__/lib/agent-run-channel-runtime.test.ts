import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/db", () => ({ default: () => ({}) }))

import { runChannelEnabled, shouldStartRunChannel } from "@/lib/agent-run-channel-runtime"

const withChannel = { runChannel: async () => ({ url: "wss://x", headers: {} }) }
const withoutChannel = {}

describe("runChannelEnabled", () => {
  it("is off by default and for anything other than exactly \"1\"", () => {
    expect(runChannelEnabled({})).toBe(false)
    for (const value of ["", "0", "true", "TRUE", "yes", " 1", "1 ", "on"]) {
      expect(runChannelEnabled({ AGENT_RUN_CHANNEL: value })).toBe(false)
    }
    expect(runChannelEnabled({ AGENT_RUN_CHANNEL: "1" })).toBe(true)
  })
})

/** The cases the flag gate exists for. Returns the names of those a given decision function gets wrong. */
function failedFlagGateCases(decide: (sandbox: object, env: Record<string, string | undefined>) => boolean): string[] {
  const on = { AGENT_RUN_CHANNEL: "1" }
  const cases: [string, boolean, boolean][] = [
    ["flag off with a handle that has runChannel does not start", decide(withChannel, {}), false],
    ["flag \"true\" does not start", decide(withChannel, { AGENT_RUN_CHANNEL: "true" }), false],
    ["flag on without runChannel (Vercel handle) does not start", decide(withoutChannel, on), false],
    ["flag on with runChannel starts", decide(withChannel, on), true],
  ]
  return cases.filter(([, got, want]) => got !== want).map(([name]) => name)
}

describe("shouldStartRunChannel", () => {
  it("starts only when the flag is on and the handle can host a run server", () => {
    expect(failedFlagGateCases(shouldStartRunChannel)).toEqual([])
  })

  it("mutation: dropping the flag gate makes the flag-off case fail", () => {
    const withoutFlagGate = (sandbox: { runChannel?: unknown }) => typeof sandbox.runChannel === "function"
    expect(failedFlagGateCases(withoutFlagGate)).toEqual(expect.arrayContaining(["flag off with a handle that has runChannel does not start", "flag \"true\" does not start"]))
  })

  it("mutation: dropping the handle check makes the Vercel-handle case fail", () => {
    const withoutHandleCheck = (_sandbox: object, env: Record<string, string | undefined>) => runChannelEnabled(env)
    expect(failedFlagGateCases(withoutHandleCheck)).toEqual(["flag on without runChannel (Vercel handle) does not start"])
  })
})
