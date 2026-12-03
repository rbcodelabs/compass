// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { LivePreviewPanel } from "@/components/agent/live-preview-panel"

const fetchMock = vi.fn()
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }))
const LINK = { url: "https://abc.preview.example.net/", expiresAt: Date.now() + 3_600_000 }

const renderPanel = (props: Partial<React.ComponentProps<typeof LivePreviewPanel>> = {}) =>
  render(
    <LivePreviewPanel conversationId="c1" workspaceId="w1" busy={false} {...props}>
      <div data-testid="thread">thread</div>
    </LivePreviewPanel>,
  )

beforeEach(() => vi.stubGlobal("fetch", fetchMock))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe("LivePreviewPanel", () => {
  it("shows only the thread, no button and no iframe, when the feature is off", async () => {
    fetchMock.mockImplementation(() => json({ enabled: false }))
    renderPanel()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(screen.getByTestId("thread")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /preview/i })).toBeNull()
    expect(document.querySelector("iframe")).toBeNull()
  })

  it("trusts enabled: a disabled answer that still carries a sandbox shows nothing", async () => {
    fetchMock.mockImplementation(() => json({ enabled: false, sandbox: { class: "developer", running: true }, ports: [3000] }))
    renderPanel()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(screen.queryByRole("button", { name: /preview/i })).toBeNull()
  })

  it("shows no button when the sandbox cannot expose a port (the API answers no sandbox)", async () => {
    fetchMock.mockImplementation(() => json({ enabled: true, sandbox: null, ports: [] }))
    renderPanel()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(screen.queryByRole("button", { name: /preview/i })).toBeNull()
  })

  it("shows no button for an error answer or a non-JSON answer", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response("<html>nope</html>", { status: 200 })))
    renderPanel()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(screen.queryByRole("button", { name: /preview/i })).toBeNull()
  })

  it("does nothing without a conversation", () => {
    renderPanel({ conversationId: null })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: /preview/i })).toBeNull()
  })

  it("opens the pane, mints a link for the first listening port and frames it in a restricted iframe", async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === "POST" ? json(LINK) : json({ enabled: true, sandbox: { class: "developer", running: true }, ports: [3000, 5173] }),
    )
    renderPanel()
    const button = await screen.findByRole("button", { name: "Preview" })
    expect(document.querySelector("iframe")).toBeNull()
    fireEvent.click(button)
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull())
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!
    expect(post[0]).toContain("/api/agent/conversations/c1/preview?workspaceId=w1")
    expect(JSON.parse(post[1].body)).toEqual({ port: 3000 })
    const frame = document.querySelector("iframe")!
    expect(frame.getAttribute("src")).toBe(LINK.url)
    const sandbox = frame.getAttribute("sandbox")!
    expect(sandbox).toContain("allow-scripts")
    for (const denied of ["allow-top-navigation", "allow-downloads", "allow-pointer-lock"]) expect(sandbox).not.toContain(denied)
    expect(frame.hasAttribute("allow")).toBe(false)
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer")
    expect(screen.getByTestId("thread")).toBeTruthy()
  })

  it("says nothing is listening instead of minting when no port is open", async () => {
    fetchMock.mockImplementation(() => json({ enabled: true, sandbox: { class: "standard", running: true }, ports: [] }))
    renderPanel()
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }))
    expect(await screen.findByText(/nothing is listening yet/i)).toBeTruthy()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false)
  })

  it("surfaces a mint failure and shows no iframe", async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === "POST" ? json({ error: "Nothing is listening on that port." }, 409) : json({ enabled: true, sandbox: { class: "developer", running: true }, ports: [3000] }),
    )
    renderPanel()
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }))
    expect((await screen.findByRole("alert")).textContent).toContain("Nothing is listening on that port.")
    expect(document.querySelector("iframe")).toBeNull()
  })

  it("in the rail, offers 'Open preview' that goes full screen instead of docking", async () => {
    fetchMock.mockImplementation(() => json({ enabled: true, sandbox: { class: "developer", running: true }, ports: [3000] }))
    const openFullScreen = vi.fn()
    renderPanel({ compact: true, openFullScreen })
    fireEvent.click(await screen.findByRole("button", { name: "Open preview" }))
    expect(openFullScreen).toHaveBeenCalledTimes(1)
    expect(document.querySelector("iframe")).toBeNull()
  })

  it("opens on arrival for the ?preview=1 deep link", async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === "POST" ? json(LINK) : json({ enabled: true, sandbox: { class: "developer", running: true }, ports: [3000] }),
    )
    renderPanel({ initialOpen: true })
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull())
  })

  it("issues a single GET on initial idle mount and rejects non-http(s) minted URLs", async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? json({ url: "javascript:alert(1)", expiresAt: Date.now() + 3_600_000 })
        : json({ enabled: true, sandbox: { class: "developer", running: true }, ports: [3000] }),
    )
    renderPanel()
    const button = await screen.findByRole("button", { name: "Preview" })
    expect(fetchMock.mock.calls.filter(([, init]) => !init?.method || init.method === "GET")).toHaveLength(1)
    fireEvent.click(button)
    expect((await screen.findByRole("alert")).textContent).toContain("Could not open the preview.")
    expect(document.querySelector("iframe")).toBeNull()
  })
})
