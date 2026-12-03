// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }))
vi.mock("next/navigation", () => ({ useRouter: () => router }))
vi.mock("@/components/agent/markdown", () => ({ Markdown: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
import { AgentChat } from "@/components/agent/agent-chat"
const props = { workspaceId: "workspace", basePath: "/org/workspace", conversations: [], activeConversationId: "conversation", initialMessages: [], userInitials: "PM", userId: "user-1" }

// Opening a conversation now makes two independent lookups: this file's subject,
// the interview-processing poll, plus the reattach probe asking whether a
// background run is already in flight. So a mock has to route by URL rather than
// answer everything identically — and it has to build a *fresh* Response per call,
// because a single Response body can only be read once and the two readers would
// otherwise fight over it.
const routed = (processing: () => Response) =>
  vi.fn(async (url: string) =>
    url.includes("/processing") ? processing() : new Response(JSON.stringify({ run: null, available: true })))
const processingCalls = (fetch: ReturnType<typeof routed>) =>
  fetch.mock.calls.filter(([url]) => String(url).includes("/processing"))
const turnCalls = (fetch: ReturnType<typeof routed>) =>
  fetch.mock.calls.filter(([url]) => url === "/api/agent/turn")

beforeEach(() => { vi.clearAllMocks(); Element.prototype.scrollIntoView = vi.fn() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
it("shows persisted successful edits even with no assistant message", async () => {
  vi.stubGlobal("fetch", routed(() => new Response(JSON.stringify({ status: "SUCCEEDED", interviewId: "interview", receipt: { changedFields: ["description"], before: { description: "Old wording" }, after: { description: "New wording" }, targetUrl: "/org/workspace/opportunities/item" } }))))
  render(<AgentChat {...props} />)
  expect(await screen.findByText("Item updated")).toBeVisible()
  expect(screen.getByText("description")).toBeVisible()
  expect(screen.getByText("Old wording")).toBeVisible()
  expect(screen.getByText("New wording")).toBeVisible()
  expect(screen.getByRole("link", { name: "Open updated item" })).toHaveAttribute("href", "/org/workspace/opportunities/item")
})
it("requires server permission for terminal follow-up chat and marks it as continuation", async () => {
  const fetch = vi.fn(async (url: string) => url.includes("/processing") ? new Response(JSON.stringify({ status: "SUCCEEDED", canContinue: true, interviewId: "interview", receipt: { changedFields: [], targetUrl: "/item" } })) : new Response("event: result\ndata: {}\n\n"))
  vi.stubGlobal("fetch", fetch)
  render(<AgentChat {...props} />)
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled())
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Explain the change" } })
  fireEvent.click(screen.getByRole("button", { name: "Send message" }))
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/agent/turn", expect.objectContaining({ body: expect.stringContaining('"continue":true') })))
})
it("does not dispatch when processing status cannot be checked", async () => {
  const fetch = routed(() => new Response("unavailable", { status: 503 }))
  vi.stubGlobal("fetch", fetch)
  render(<AgentChat {...props} />)
  expect(await screen.findByText(/Unable to check processing status/)).toBeVisible()
  expect(screen.getByRole("textbox")).toBeDisabled()
  // The point is that an unreadable status starts no work: polled once, dispatched
  // nothing. (Counting every call would now also count the reattach probe.)
  expect(processingCalls(fetch)).toHaveLength(1)
  expect(turnCalls(fetch)).toHaveLength(0)
})
it("does not dispatch a duplicate request for a running interview", async () => {
  const fetch = routed(() => new Response(JSON.stringify({ status: "RUNNING", interviewId: "interview", receipt: null })))
  vi.stubGlobal("fetch", fetch)
  render(<AgentChat {...props} />)
  expect(await screen.findByText(/Updating your item/)).toBeVisible()
  expect(turnCalls(fetch)).toHaveLength(0)
})
it("keeps normal conversation composer available when no interview is linked", async () => {
  // Only the processing lookup 404s (no interview linked). A 404 from the roster or
  // transcript routes would mean the conversation itself is gone, which is a
  // different, access-lost state covered below.
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    url.includes("/processing") ? new Response("", { status: 404 }) : new Response(JSON.stringify({ run: null, available: true }))))
  render(<AgentChat {...props} />)
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled())
})
it("shows no-change receipts rather than claiming an edit", async () => {
  vi.stubGlobal("fetch", routed(() => new Response(JSON.stringify({ status: "SUCCEEDED", interviewId: "interview", receipt: { changedFields: [], targetUrl: "/org/workspace/item" } }))))
  render(<AgentChat {...props} />)
  expect(await screen.findByText("No changes saved")).toBeVisible()
  expect(screen.queryByText("Item updated")).not.toBeInTheDocument()
})
it("automatically starts pending handoff once", async () => {
  const fetch = vi.fn(async (url: string) => url.includes("/processing") ? new Response(JSON.stringify({ status: "PENDING", interviewId: "interview", receipt: null })) : new Response("event: result\ndata: {}\n\n"))
  vi.stubGlobal("fetch", fetch)
  render(<AgentChat {...props} />)
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === "/api/agent/turn")).toHaveLength(1))
})
it("retries failed processing only after an explicit click", async () => {
  const fetch = vi.fn(async (url: string) => url.includes("/processing") ? new Response(JSON.stringify({ status: "FAILED", interviewId: "interview", receipt: null })) : new Response("event: result\ndata: {}\n\n"))
  vi.stubGlobal("fetch", fetch)
  render(<AgentChat {...props} />)
  fireEvent.click(await screen.findByRole("button", { name: "Retry update" }))
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/agent/turn", expect.objectContaining({ body: expect.stringContaining('"retry":true') })))
  expect(fetch.mock.calls.filter(([url]) => url === "/api/agent/turn")).toHaveLength(1)
})
it("aborts a previous conversation stream and permits sending in the new conversation", async () => {
  let release!: (response: Response) => void
  let oldSignal: AbortSignal | undefined
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/processing")) return new Response("", { status: 404 })
    if (String(init?.body).includes('"conversationId":"conversation"')) {
      oldSignal = init?.signal as AbortSignal
      return new Promise<Response>(resolve => { release = resolve })
    }
    return new Response('event: result\ndata: {"text":"New conversation reply"}\n\n')
  })
  vi.stubGlobal("fetch", fetch)
  const view = render(<AgentChat {...props} />)
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled())
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Old message" } })
  fireEvent.click(screen.getByRole("button", { name: "Send message" }))
  await waitFor(() => expect(oldSignal).toBeDefined())
  view.rerender(<AgentChat {...props} activeConversationId="next" />)
  expect(oldSignal?.aborted).toBe(true)
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled())
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "New message" } })
  fireEvent.click(screen.getByRole("button", { name: "Send message" }))
  expect(await screen.findByText("New conversation reply")).toBeVisible()
  release(new Response('event: result\ndata: {"text":"Old conversation reply"}\n\n'))
  await waitFor(() => expect(screen.queryByText("Old conversation reply")).not.toBeInTheDocument())
})
it("stops polling and reports an expired session on 401", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const fetch = routed(() => new Response("Unauthorized", { status: 401 }))
    vi.stubGlobal("fetch", fetch)
    render(<AgentChat {...props} />)
    expect(await screen.findByText(/session expired/i)).toBeVisible()
    // The old behaviour retried every 5s; advance past that window and confirm no retry.
    await vi.advanceTimersByTimeAsync(6000)
    expect(processingCalls(fetch)).toHaveLength(1)
    expect(turnCalls(fetch)).toHaveLength(0)
  } finally {
    vi.useRealTimers()
  }
})
it("keeps the rendered reply when a refresh of the same thread lacks it, and drops it once stored", async () => {
  vi.stubGlobal("fetch", routed(() => new Response("gone", { status: 404 })))
  const user = { id: "u1", role: "user" as const, content: "Hello there" }
  const reply = { id: "a-1700000000000", role: "assistant" as const, content: "Provisional reply" }
  const { rerender } = render(<AgentChat {...props} initialMessages={[user, reply]} />)
  expect(screen.getByText("Provisional reply")).toBeVisible()
  // Server refresh of the same conversation: the stored history does not have the reply yet.
  rerender(<AgentChat {...props} initialMessages={[user]} />)
  expect(screen.getByText("Provisional reply")).toBeVisible()
  // The stored copy arrives under its own id: shown once, the provisional one is dropped.
  rerender(<AgentChat {...props} initialMessages={[user, { id: "m2", role: "assistant", content: "Stored reply" }]} />)
  expect(screen.getByText("Stored reply")).toBeVisible()
  expect(screen.queryByText("Provisional reply")).toBeNull()
})
it("does not carry a rendered reply into a different conversation", async () => {
  vi.stubGlobal("fetch", routed(() => new Response("gone", { status: 404 })))
  const reply = { id: "a-1700000000000", role: "assistant" as const, content: "Provisional reply" }
  const { rerender } = render(<AgentChat {...props} initialMessages={[reply]} />)
  expect(screen.getByText("Provisional reply")).toBeVisible()
  rerender(<AgentChat {...props} activeConversationId="other" initialMessages={[]} />)
  expect(screen.queryByText("Provisional reply")).toBeNull()
})
