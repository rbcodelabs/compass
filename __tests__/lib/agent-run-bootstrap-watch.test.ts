import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CommandHandle, CommandResult, LogLine } from "@/lib/sandbox-provider"

const mocks = vi.hoisted(() => ({
  finalizeAgentRun: vi.fn(),
}))

vi.mock("@/lib/agent-runs", () => ({
  finalizeAgentRun: (...args: unknown[]) => mocks.finalizeAgentRun(...args),
}))

import { watchDetachedRunStartup } from "@/lib/agent-run-bootstrap-watch"

const prisma = {} as never

describe("watchDetachedRunStartup", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.finalizeAgentRun.mockResolvedValue({ finalized: true, status: "FAILED" })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("drains stderr and finalizes the run FAILED with RUN_START_FAILED on immediate non-zero exit", async () => {
    const command: Pick<CommandHandle, "wait" | "logs"> = {
      wait: vi.fn().mockResolvedValue({ exitCode: 1 }),
      async *logs(): AsyncIterable<LogLine> {
        yield { stream: "stdout", data: "ignored stdout\n" }
        yield { stream: "stderr", data: "Error: Cannot find module '@anthropic-ai/claude-agent-sdk'\n" }
        yield { stream: "stderr", data: "    at loadESM\n" }
      },
    }

    const result = await watchDetachedRunStartup({ prisma, runId: "run-1", command, windowMs: 500 })

    expect(result).toEqual({ failed: true, finalized: true, exitCode: 1 })
    expect(mocks.finalizeAgentRun).toHaveBeenCalledTimes(1)
    expect(mocks.finalizeAgentRun).toHaveBeenCalledWith({
      prisma,
      runId: "run-1",
      status: "FAILED",
      errorCode: "RUN_START_FAILED",
      error: expect.stringContaining("Agent process exited immediately with code 1."),
    })
    const passedError = mocks.finalizeAgentRun.mock.calls[0][0].error as string
    expect(passedError).toContain("Cannot find module '@anthropic-ai/claude-agent-sdk'")
    expect(passedError).not.toContain("ignored stdout")
  })

  it("does not finalize when the process exits cleanly with code 0", async () => {
    const logs = vi.fn()
    const command: Pick<CommandHandle, "wait" | "logs"> = {
      wait: vi.fn().mockResolvedValue({ exitCode: 0 }),
      logs,
    }

    const result = await watchDetachedRunStartup({ prisma, runId: "run-2", command, windowMs: 500 })

    expect(result).toEqual({ failed: false })
    expect(logs).not.toHaveBeenCalled()
    expect(mocks.finalizeAgentRun).not.toHaveBeenCalled()
  })

  it("does not finalize when the process stays running past windowMs and wait aborts", async () => {
    const command: Pick<CommandHandle, "wait" | "logs"> = {
      wait: vi.fn(
        (opts?: { signal?: AbortSignal }) =>
          new Promise<CommandResult>((_, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
          }),
      ),
      async *logs(): AsyncIterable<LogLine> {},
    }

    const result = await watchDetachedRunStartup({ prisma, runId: "run-3", command, windowMs: 25 })

    expect(result).toEqual({ failed: false })
    expect(mocks.finalizeAgentRun).not.toHaveBeenCalled()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it("resolves cleanly when the worker already finalized the run", async () => {
    mocks.finalizeAgentRun.mockResolvedValue({ finalized: false, status: "FAILED" })
    const command: Pick<CommandHandle, "wait" | "logs"> = {
      wait: vi.fn().mockResolvedValue({ exitCode: 1 }),
      async *logs(): AsyncIterable<LogLine> {
        yield { stream: "stderr", data: "fatal crash\n" }
      },
    }

    const result = await watchDetachedRunStartup({ prisma, runId: "run-4", command, windowMs: 500 })

    expect(result).toEqual({ failed: true, finalized: false, exitCode: 1 })
    expect(mocks.finalizeAgentRun).toHaveBeenCalledTimes(1)
  })

  it("still finalizes with the exit code message when logs() throws", async () => {
    const command: Pick<CommandHandle, "wait" | "logs"> = {
      wait: vi.fn().mockResolvedValue({ exitCode: 137 }),
      logs() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => Promise.reject(new Error("log stream unavailable")),
            }
          },
        }
      },
    }

    const result = await watchDetachedRunStartup({ prisma, runId: "run-5", command, windowMs: 500 })

    expect(result).toEqual({ failed: true, finalized: true, exitCode: 137 })
    expect(mocks.finalizeAgentRun).toHaveBeenCalledWith({
      prisma,
      runId: "run-5",
      status: "FAILED",
      errorCode: "RUN_START_FAILED",
      error: "Agent process exited immediately with code 137.",
    })
  })

  it("is a no-op when command is missing or lacks wait()", async () => {
    expect(await watchDetachedRunStartup({ prisma, runId: "run-6", command: undefined })).toEqual({ failed: false })
    expect(await watchDetachedRunStartup({ prisma, runId: "run-7", command: null })).toEqual({ failed: false })
    expect(
      await watchDetachedRunStartup({
        prisma,
        runId: "run-8",
        command: {} as Pick<CommandHandle, "wait" | "logs">,
      }),
    ).toEqual({ failed: false })
    expect(mocks.finalizeAgentRun).not.toHaveBeenCalled()
  })
})
