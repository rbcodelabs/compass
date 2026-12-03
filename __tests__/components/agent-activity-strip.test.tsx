// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"

vi.mock("@/components/tool-approval/approval-card", () => ({ ToolApprovalCard: () => null }))
vi.mock("@/components/agent/tracked-decision-card", () => ({ TrackedDecisionChatCard: () => null }))

import { AgentActivity, summarizeSteps } from "@/components/agent/agent-activity"
import type { StepStatus, ToolStep } from "@/lib/agent-run-stream"

afterEach(cleanup)

const step = (id: string, label: string, status: StepStatus = "done", extra: Partial<ToolStep> = {}): ToolStep => ({ id, label, status, ...extra })

describe("summarizeSteps", () => {
  it("counts commands and edited files in the past tense", () => {
    const steps = [...[1, 2, 3, 4].map((i) => step(`b${i}`, "Bash")), ...[1, 2, 3, 4].map((i) => step(`e${i}`, "Edit file.ts"))]
    expect(summarizeSteps(steps, false)).toBe("Ran 4 commands, edited 4 files")
  })

  it("uses singular nouns for a count of one", () => {
    expect(summarizeSteps([step("1", "Bash")], false)).toBe("Ran 1 command")
    expect(summarizeSteps([step("1", "Write x.ts")], false)).toBe("Edited 1 file")
  })

  it("switches to the present tense while a call is running", () => {
    expect(summarizeSteps([step("1", "Bash"), step("2", "Read a.ts"), step("3", "Grep foo")], true)).toBe("Running 1 command, reading 2 files")
  })

  it("groups web lookups and unrecognised tools", () => {
    expect(summarizeSteps([step("1", "WebSearch q"), step("2", "WebFetch u"), step("3", "mcp__compass__list_tasks")], false)).toBe("Searched the web ×2, made 1 tool call")
    expect(summarizeSteps([step("1", "WebSearch q")], false)).toBe("Searched the web")
  })

  it("is empty for no steps", () => {
    expect(summarizeSteps([], false)).toBe("")
  })
})

describe("tool strip", () => {
  it("collapses the calls into one summary line and expands to the individual rows", () => {
    render(<AgentActivity toolCalls={[step("1", "Bash"), step("2", "Edit a.ts")]} running={false} />)
    const toggle = screen.getByRole("button", { name: /Ran 1 command, edited 1 file/ })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("Edit a.ts")).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText("Edit a.ts")).toBeInTheDocument()
  })

  it("shows the running call and a danger dot for failures", () => {
    const { container, rerender } = render(<AgentActivity toolCalls={[step("1", "Bash", "done"), step("2", "Bash", "running", { detail: "pnpm test" })]} running />)
    expect(screen.getByText(/pnpm test/)).toBeInTheDocument()
    expect(container.querySelector(".animate-pulse")).not.toBeNull()
    rerender(<AgentActivity toolCalls={[step("1", "Bash", "error")]} running={false} />)
    expect(screen.getByText(/1 failed/)).toBeInTheDocument()
    expect(container.querySelector(".bg-status-danger")).not.toBeNull()
  })

  it("leaves subagent report cards alone", () => {
    render(
      <AgentActivity
        toolCalls={[step("1", "Bash")]}
        subagents={[{ id: "t1", description: "Check the roadmap", agentType: "compass-reader", status: "done", steps: [step("s1", "List roadmap items")], report: { status: "done", durationMs: 4200, costUsd: 0.12, summary: "Found 3 items." } }]}
        running={false}
      />,
    )
    expect(screen.getByTestId("subagent-summary-card")).toBeInTheDocument()
    expect(screen.getByText("Done")).toBeInTheDocument()
    expect(screen.getByText("~$0.12")).toBeInTheDocument()
  })
})
