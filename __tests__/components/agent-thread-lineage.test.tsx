// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AgentThreadLineage, threadStatusStyle } from "@/components/agent/agent-thread-lineage"

const WS = "0b6f3c9e-6a1d-4c1e-9d3a-2f0c8e7b5a41"
const BASE = "/bankrate/compass-internal"

const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }))
const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal("fetch", fetchMock)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const renderStrip = (conversationId = "c1", refreshKey: unknown = 0) =>
  render(<AgentThreadLineage conversationId={conversationId} workspaceId={WS} basePath={BASE} refreshKey={refreshKey} />)

describe("threadStatusStyle", () => {
  it("labels each run status, marks only queued and running as live, and never guesses", () => {
    expect(threadStatusStyle("QUEUED")).toMatchObject({ label: "Queued", live: true })
    expect(threadStatusStyle("RUNNING")).toMatchObject({ label: "Running", live: true })
    expect(threadStatusStyle("SUCCEEDED")).toMatchObject({ label: "Done", live: false })
    expect(threadStatusStyle("FAILED")).toMatchObject({ label: "Failed", live: false })
    expect(threadStatusStyle("INTERRUPTED")).toMatchObject({ label: "Stopped", live: false })
    expect(threadStatusStyle("CANCELED")).toMatchObject({ label: "Canceled", live: false })
    expect(threadStatusStyle(null)).toMatchObject({ label: "No run", live: false })
    expect(threadStatusStyle("SOMETHING_NEW")).toMatchObject({ label: "No run", live: false })
  })
})

describe("AgentThreadLineage", () => {
  it("shows where a thread was spawned from, linking to the parent", async () => {
    fetchMock.mockImplementation(() => reply({ parent: { id: "p1", title: "Plan agent thread tools", status: "RUNNING" }, children: [] }))
    renderStrip()
    const link = await screen.findByRole("link", { name: "Plan agent thread tools" })
    expect(link).toHaveAttribute("href", BASE + "/agent?c=p1")
    expect(screen.getByText("Spawned from")).toBeInTheDocument()
    expect(screen.queryByText(/Spawned threads/)).not.toBeInTheDocument()
    expect(fetchMock.mock.calls[0][0]).toBe("/api/agent/conversations/c1/lineage?workspaceId=" + WS)
  })

  it("lists the threads this one started, each with its status and a link", async () => {
    fetchMock.mockImplementation(() =>
      reply({
        parent: null,
        children: [
          { id: "k1", title: "Audit conversation access", status: "SUCCEEDED" },
          { id: "k2", title: "Draft read-tools PR", status: "FAILED" },
          { id: "k3", title: "Not started yet", status: null },
        ],
      }),
    )
    renderStrip()
    expect(await screen.findByText("Spawned threads (3)")).toBeInTheDocument()
    const audit = screen.getByRole("link", { name: /Audit conversation access/ })
    expect(audit).toHaveAttribute("href", BASE + "/agent?c=k1")
    expect(audit).toHaveTextContent("Done")
    expect(screen.getByRole("link", { name: /Draft read-tools PR/ })).toHaveTextContent("Failed")
    expect(screen.getByRole("link", { name: /Not started yet/ })).toHaveTextContent("No run")
    expect(screen.queryByText("Spawned from")).not.toBeInTheDocument()
  })

  it("renders nothing for a thread with no lineage, so an ordinary chat shows no empty shell", async () => {
    fetchMock.mockImplementation(() => reply({ parent: null, children: [] }))
    const { container } = renderStrip()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
  })

  it("renders nothing, and does not throw, when the lineage cannot be read", async () => {
    fetchMock.mockImplementation(() => reply({ error: "nope" }, 404))
    const { container } = renderStrip()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
    fetchMock.mockImplementation(() => Promise.reject(new Error("offline")))
    cleanup()
    const again = renderStrip("c2")
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(again.container).toBeEmptyDOMElement()
  })

  it("never shows the previous chat threads while the next chat is loading", async () => {
    fetchMock.mockImplementationOnce(() => reply({ parent: { id: "p1", title: "First chat parent", status: null }, children: [] }))
    const view = renderStrip("c1")
    await screen.findByText("First chat parent")
    fetchMock.mockImplementationOnce(() => new Promise(() => {}))
    view.rerender(<AgentThreadLineage conversationId="c2" workspaceId={WS} basePath={BASE} refreshKey={0} />)
    expect(screen.queryByText("First chat parent")).not.toBeInTheDocument()
  })

  it("reloads when the chat finishes a turn, so a spawn made during it appears", async () => {
    fetchMock.mockImplementationOnce(() => reply({ parent: null, children: [] }))
    const view = renderStrip("c1", false)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    fetchMock.mockImplementationOnce(() => reply({ parent: null, children: [{ id: "k1", title: "Just spawned", status: "QUEUED" }] }))
    view.rerender(<AgentThreadLineage conversationId="c1" workspaceId={WS} basePath={BASE} refreshKey={true} />)
    expect(await screen.findByRole("link", { name: /Just spawned/ })).toHaveTextContent("Queued")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("uses routeSegment so /conversations links stay in the Conversations hub", async () => {
    fetchMock.mockImplementation(() =>
      reply({
        parent: { id: "p1", title: "Root thread", status: "SUCCEEDED" },
        children: [{ id: "k1", title: "Child thread", status: "RUNNING" }],
      }),
    )
    render(<AgentThreadLineage conversationId="c1" workspaceId={WS} basePath={BASE} routeSegment="conversations" refreshKey={0} />)
    expect(await screen.findByRole("link", { name: "Root thread" })).toHaveAttribute("href", BASE + "/conversations?c=p1")
    expect(screen.getByRole("link", { name: /Child thread/ })).toHaveAttribute("href", BASE + "/conversations?c=k1")
  })

  it("polls while a child is still running, and stops once none are", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fetchMock.mockImplementationOnce(() => reply({ parent: null, children: [{ id: "k1", title: "Working", status: "RUNNING" }] }))
    renderStrip()
    await screen.findByRole("link", { name: /Working/ })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockImplementationOnce(() => reply({ parent: null, children: [{ id: "k1", title: "Working", status: "SUCCEEDED" }] }))
    await vi.advanceTimersByTimeAsync(15_000)
    await waitFor(() => expect(screen.getByRole("link", { name: /Working/ })).toHaveTextContent("Done"))
    const calls = fetchMock.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(2)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(calls)
  })
})
