// @vitest-environment jsdom
//
// FB-8 / TASK-232: a tall stack of footer controls (most visibly a multi-question
// AskUserQuestion) was clipped at the bottom of the viewport with no scrollbar,
// because the footer rendered with unconstrained height inside an overflow-hidden
// ancestor. Mouse/trackpad users had no way to reach the lower options or the
// Submit button. This asserts the footer's interactive-control stack is wrapped in
// a bounded, scrollable container, and that the composer stays outside it (always
// reachable even when the stack above it overflows).
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }))

import { AgentChat } from "@/components/agent/agent-chat"
import type { AgentBoardCardPendingQuestion } from "@/lib/agent-board"

const CONV = "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b312"

function props(over: Record<string, unknown> = {}) {
  return {
    workspaceId: "ws-1",
    basePath: "/acme/product",
    conversations: [{ id: CONV, title: "Thread" }],
    activeConversationId: CONV,
    initialMessages: [],
    userInitials: "RB",
    userId: "user-1",
    initialVisibility: "WORKSPACE" as const,
    ...over,
  }
}

// Several questions, each with several options, is exactly the shape that used to
// push the Submit button off the bottom of the screen.
const manyQuestions: AgentBoardCardPendingQuestion[] = Array.from({ length: 4 }, (_, qi) => ({
  id: `question-${qi}`,
  conversationId: CONV,
  runId: "run-1",
  header: `Topic ${qi}`,
  question: `Question number ${qi}?`,
  options: Array.from({ length: 4 }, (_, oi) => ({
    label: `Option ${qi}-${oi}`,
    description: `Description for option ${qi}-${oi}`,
  })),
  multiSelect: false,
  allowOther: true,
  status: "PENDING" as const,
  answerText: null,
  createdAt: "2026-11-14T12:00:00.000Z",
}))

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/questions?")) {
        return new Response(JSON.stringify({ questions: manyQuestions }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("AgentChat footer scroll containment (AskUserQuestion clipping)", () => {
  it("wraps a tall AskUserQuestion stack in its own scroll container instead of letting it overflow the footer", async () => {
    render(<AgentChat {...props()} />)

    const prompt = await screen.findByTestId("chat-question-prompt")
    // All 4 questions actually rendered (nothing truncated by `compact` mode here).
    expect(screen.getAllByText(/^Question number \d\?$/)).toHaveLength(4)

    // Walk up from the question card to find the nearest ancestor that constrains
    // and scrolls its own height -- that is the fix. Without it, this search must
    // reach <body> (or fail) because nothing between the card and the document
    // bounds its height.
    let node: HTMLElement | null = prompt.parentElement
    let scrollWrapper: HTMLElement | null = null
    while (node && node !== document.body) {
      if (node.className.includes("overflow-y-auto") && node.className.includes("max-h-")) {
        scrollWrapper = node
        break
      }
      node = node.parentElement
    }
    expect(scrollWrapper).not.toBeNull()
    expect(scrollWrapper?.contains(prompt)).toBe(true)

    // The composer's send affordance must stay OUTSIDE that scroll container, so it
    // is never clipped by, or scrolled away with, a tall question stack above it.
    const composerTextbox = screen.getByRole("textbox")
    expect(scrollWrapper?.contains(composerTextbox)).toBe(false)
  })

  it("still renders a short, single question without an unnecessary scroll affordance changing its content", async () => {
    const oneQuestion: AgentBoardCardPendingQuestion[] = [
      {
        id: "q-solo",
        conversationId: CONV,
        runId: "run-1",
        header: null as unknown as string,
        question: "Proceed?",
        options: [{ label: "Yes" }, { label: "No" }],
        multiSelect: false,
        allowOther: false,
        status: "PENDING",
        answerText: null,
        createdAt: "2026-11-14T12:00:00.000Z",
      },
    ]
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/questions?")) {
          return new Response(JSON.stringify({ questions: oneQuestion }), { status: 200 })
        }
        return new Response(JSON.stringify({}), { status: 200 })
      }),
    )

    render(<AgentChat {...props()} />)
    await waitFor(() => expect(screen.getByText("Proceed?")).toBeVisible())
    expect(screen.getByRole("button", { name: "Yes" })).toBeVisible()
    expect(screen.getByRole("button", { name: "No" })).toBeVisible()
  })
})
