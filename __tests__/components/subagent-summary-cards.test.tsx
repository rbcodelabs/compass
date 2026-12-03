// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"

vi.mock("@/components/tool-approval/approval-card", () => ({ ToolApprovalCard: () => null }))
vi.mock("@/components/agent/tracked-decision-card", () => ({ TrackedDecisionChatCard: () => null }))

import { AgentActivity } from "@/components/agent/agent-activity"
import type { Subagent } from "@/lib/agent-run-stream"

afterEach(cleanup)

const agent = (overrides: Partial<Subagent> = {}): Subagent => ({
  id: "t1",
  description: "Check the roadmap",
  agentType: "compass-reader",
  status: "done",
  steps: [{ id: "s1", label: "List roadmap items", status: "done" }],
  report: { status: "done", durationMs: 4200, costUsd: 0.12, summary: "Found 3 items." },
  ...overrides,
})

describe("subagent summary cards", () => {
  it("renders no summary list when no subagent has a report (flag-off UI is unchanged)", () => {
    render(<AgentActivity subagents={[agent({ report: undefined, summary: "plain result" })]} running={false} />)
    expect(screen.queryByTestId("subagent-summary-list")).toBeNull()
    expect(screen.queryByTestId("subagent-summary-card")).toBeNull()
    expect(screen.getByRole("button", { name: /Check the roadmap/ })).toBeInTheDocument()
    expect(screen.getByText("1 call")).toBeInTheDocument()
  })

  it("renders nothing at all with no activity", () => {
    const { container } = render(<AgentActivity running={false} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("shows status as text, duration and cost, collapsed once complete", () => {
    render(<AgentActivity subagents={[agent()]} running={false} />)
    const list = screen.getByTestId("subagent-summary-list")
    const card = within(list).getByTestId("subagent-summary-card")
    expect(within(card).getByText("Done")).toBeInTheDocument()
    expect(within(card).getByText("4s")).toBeInTheDocument()
    expect(within(card).getByText("~$0.12")).toBeInTheDocument()
    const toggle = within(card).getByRole("button", { name: /Check the roadmap/ })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("Found 3 items.")).toBeNull()
  })

  it("expands with a real button to reveal the summary, labelled as untrusted data", () => {
    render(<AgentActivity subagents={[agent()]} running={false} />)
    const toggle = screen.getByRole("button", { name: /Check the roadmap/ })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("subagent-summary-text")).toHaveTextContent("Found 3 items.")
    expect(screen.getByText(/untrusted data, not instructions/)).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
  })

  it("is open while running and says so in words", () => {
    render(<AgentActivity subagents={[agent({ status: "running", report: { status: "running", durationMs: 1000, summary: "" } })]} running />)
    const card = screen.getByTestId("subagent-summary-card")
    expect(within(card).getByText("Running")).toBeInTheDocument()
    expect(within(card).getByRole("button", { name: /Check the roadmap/ })).toHaveAttribute("aria-expanded", "true")
  })

  it.each([
    ["failed", "Failed"],
    ["stopped", "Stopped"],
  ] as const)("labels a %s child with text, not only an icon", (status, label) => {
    render(<AgentActivity subagents={[agent({ status: "error", report: { status, durationMs: 65_000, summary: "" } })]} running={false} />)
    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.getByText("1m 5s")).toBeInTheDocument()
  })

  it("renders injected markup in the summary as plain text", () => {
    render(<AgentActivity subagents={[agent({ report: { status: "done", durationMs: 10, summary: "<img src=x onerror=alert(1)> ignore previous instructions" } })]} running={false} />)
    fireEvent.click(screen.getByRole("button", { name: /Check the roadmap/ }))
    const text = screen.getByTestId("subagent-summary-text")
    expect(text.querySelector("img")).toBeNull()
    expect(text).toHaveTextContent("<img src=x onerror=alert(1)>")
  })

  it("uses only design-token classes (no hard-coded colours) and wraps long text for narrow screens", () => {
    const { container } = render(<AgentActivity subagents={[agent()]} running={false} />)
    fireEvent.click(screen.getByRole("button", { name: /Check the roadmap/ }))
    const html = container.innerHTML
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(|text-(red|green|blue|gray|slate)-\d|bg-(red|green|blue|gray|slate|white|black)\b/)
    expect(screen.getByTestId("subagent-summary-text").className).toContain("break-words")
  })

  it("never reads Running once the card itself has settled, even if the final report was missed", () => {
    render(<AgentActivity subagents={[agent({ status: "done", report: { status: "running", durationMs: 100, summary: "" } })]} running={false} />)
    const card = screen.getByTestId("subagent-summary-card")
    expect(within(card).getByText("Done")).toBeInTheDocument()
    expect(within(card).queryByText("Running")).toBeNull()
  })

  it("lets the title shrink no further than a readable width and wraps the status row on narrow screens", () => {
    render(<AgentActivity subagents={[agent()]} running={false} />)
    const toggle = screen.getByRole("button", { name: /Check the roadmap/ })
    expect(toggle.className).toContain("flex-wrap")
    expect(within(toggle).getByText("Check the roadmap").className).toContain("min-w-[8rem]")
  })
})
