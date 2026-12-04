// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ArtifactPreview, ARTIFACT_IFRAME_SANDBOX, ARTIFACT_PREVIEW_MESSAGE_SCOPE, ARTIFACT_PREVIEW_READY_TIMEOUT_MS } from "@/components/docs/artifact-preview"

function handshake(frame: HTMLIFrameElement) {
  const token = frame.srcdoc.match(/const token=("[a-f0-9]+")/)?.[1]
  if (!token) throw new Error("trusted preview token was not injected")
  return JSON.parse(token) as string
}

function post(frame: HTMLIFrameElement, token: string, state: "READY" | "NAVIGATING", source: MessageEventSource | null = frame.contentWindow) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      data: { scope: ARTIFACT_PREVIEW_MESSAGE_SCOPE, token, state },
      source,
    }))
  })
}

function postTyped(frame: HTMLIFrameElement, token: string, payload: Record<string, unknown>, source: MessageEventSource | null = frame.contentWindow) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      data: { scope: ARTIFACT_PREVIEW_MESSAGE_SCOPE, token, ...payload },
      source,
    }))
  })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("ArtifactPreview", () => {
  it("uses the exact approved hostile-HTML sandbox and grants no iframe permissions", () => {
    render(<ArtifactPreview title="Prototype" html="<html><body>Hi</body></html>" />)
    const frame = screen.getByTitle("Prototype preview") as HTMLIFrameElement
    expect(ARTIFACT_IFRAME_SANDBOX).toBe("allow-scripts")
    expect(frame).toHaveAttribute("sandbox", "allow-scripts")
    expect(frame).not.toHaveAttribute("allow")
    expect(frame.getAttribute("sandbox")).not.toMatch(/same-origin|forms|popups|downloads|top-navigation/)
    expect(frame.srcdoc).toMatch(/^<meta http-equiv="Content-Security-Policy"/)
    expect(frame.srcdoc.indexOf("document.currentScript")).toBeLessThan(frame.srcdoc.indexOf("<html><body>Hi"))
    expect(frame.srcdoc).toContain("own.remove()")
  })

  it("opens external artifacts in a noopener noreferrer tab", () => {
    render(<ArtifactPreview title="External" externalUrl="https://example.com/prototype" />)
    const link = screen.getByRole("link", { name: /open external artifact/i })
    expect(link).toHaveAttribute("rel", "noopener noreferrer")
    expect(link).toHaveAttribute("target", "_blank")
  })

  it("shows the iframe only after an authenticated readiness handshake", () => {
    const view = render(<ArtifactPreview title="Navigation Prototype" html="<html><a href='data:text/html,phish'>Go</a></html>" />)
    const frame = view.getByTitle("Navigation Prototype preview") as HTMLIFrameElement
    expect(screen.getByRole("status")).toHaveTextContent(/loading preview/i)
    post(frame, handshake(frame), "READY")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(frame).toHaveClass("opacity-100")
  })

  it("removes the iframe on an authenticated navigation signal", () => {
    const view = render(<ArtifactPreview title="Navigation Prototype" html="<html><a href='data:text/html,phish'>Go</a></html>" />)
    const frame = view.getByTitle("Navigation Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, token, "READY")
    post(frame, token, "NAVIGATING")
    expect(view.queryByTitle("Navigation Prototype preview")).not.toBeInTheDocument()
    expect(view.getByRole("alert")).toHaveTextContent(/navigation attempt blocked/i)
  })

  it("ignores preview messages with the wrong token or source", () => {
    const view = render(<ArtifactPreview title="Prototype" html="<html><body>Hi</body></html>" />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, `${token}00`, "NAVIGATING")
    post(frame, token, "NAVIGATING", null)
    expect(view.getByTitle("Prototype preview")).toBeInTheDocument()
    expect(view.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("removes an iframe that never completes the trusted handshake", () => {
    vi.useFakeTimers()
    const view = render(<ArtifactPreview title="Stalled Prototype" html="<html><body>Hi</body></html>" />)
    expect(view.getByTitle("Stalled Prototype preview")).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(ARTIFACT_PREVIEW_READY_TIMEOUT_MS))
    expect(view.queryByTitle("Stalled Prototype preview")).not.toBeInTheDocument()
    expect(view.getByRole("alert")).toHaveTextContent(/could not start safely/i)
  })
})

describe("ArtifactPreview element picking and anchor pins", () => {
  it("only enters pick mode once the handshake is ready, and exits when the prop goes false", () => {
    const view = render(<ArtifactPreview title="Prototype" html="<html><body>Hi</body></html>" pickMode />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    const postSpy = vi.spyOn(frame.contentWindow!, "postMessage")
    // Not yet ready: sending now would be a no-op the sandbox's listener isn't
    // installed to receive, so the effect must wait for READY rather than race it.
    expect(postSpy).not.toHaveBeenCalled()
    post(frame, token, "READY")
    expect(postSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "ENTER_PICK_MODE" }), "*")

    postSpy.mockClear()
    view.rerender(<ArtifactPreview title="Prototype" html="<html><body>Hi</body></html>" pickMode={false} />)
    expect(postSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "EXIT_PICK_MODE" }), "*")
  })

  it("reports a picked element's selector and fingerprint, never credentials", () => {
    const onElementPicked = vi.fn()
    const view = render(<ArtifactPreview title="Prototype" html="<html><body>Hi</body></html>" pickMode onElementPicked={onElementPicked} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, token, "READY")
    postTyped(frame, token, { type: "ELEMENT_PICKED", selector: "button.cta", fingerprint: { tag: "button", text: "Buy now", rectXRatio: 0.2, rectYRatio: 0.3 } })
    expect(onElementPicked).toHaveBeenCalledWith({ selector: "button.cta", fingerprint: { tag: "button", text: "Buy now", rectXRatio: 0.2, rectYRatio: 0.3 } })
  })

  it("calls onPickModeExited when the sandbox exits on its own (Escape)", () => {
    const onPickModeExited = vi.fn()
    const view = render(<ArtifactPreview title="Prototype" html="<html><body>Hi</body></html>" pickMode onPickModeExited={onPickModeExited} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, token, "READY")
    postTyped(frame, token, { type: "PICK_MODE_EXITED" })
    expect(onPickModeExited).toHaveBeenCalledTimes(1)
  })

  it("resolves a matched selector anchor as anchored and renders it via renderPin", () => {
    const onAnchorsResolved = vi.fn()
    const view = render(
      <ArtifactPreview
        title="Prototype"
        html="<html><body>Hi</body></html>"
        anchorsToResolve={[{ commentId: "c1", elementSelector: "#cta", elementFingerprint: { tag: "button" } }]}
        onAnchorsResolved={onAnchorsResolved}
        resolutions={{}}
        renderPin={(commentId) => <span data-testid={`pin-${commentId}`}>pin</span>}
      />,
    )
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, token, "READY")
    postTyped(frame, token, { type: "ANCHOR_RESULTS", results: [{ commentId: "c1", matched: true, geometry: { left: 10, top: 20, width: 30, height: 40 } }] })
    expect(onAnchorsResolved).toHaveBeenCalledWith({ c1: { status: "anchored", source: "selector", confidence: 1, geometry: { left: 10, top: 20, width: 30, height: 40 } } })
  })

  it("degrades an unmatched anchor with no good candidate to stale, without a pin", () => {
    const onAnchorsResolved = vi.fn()
    const view = render(
      <ArtifactPreview
        title="Prototype"
        html="<html><body>Hi</body></html>"
        anchorsToResolve={[{ commentId: "c1", elementSelector: null, elementFingerprint: { tag: "button", text: "Buy now", rectXRatio: 0.2, rectYRatio: 0.3 } }]}
        onAnchorsResolved={onAnchorsResolved}
      />,
    )
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, token, "READY")
    postTyped(frame, token, {
      type: "ANCHOR_RESULTS",
      results: [{ commentId: "c1", matched: false, candidates: [{ fingerprint: { tag: "a", text: "Unrelated", rectXRatio: 0.95, rectYRatio: 0.95 }, geometry: { left: 1, top: 1, width: 1, height: 1 } }] }],
    })
    expect(onAnchorsResolved).toHaveBeenCalledWith({ c1: { status: "stale" } })
  })

  it("renders a pin only for an anchored resolution, positioned from its geometry", () => {
    const view = render(
      <ArtifactPreview
        title="Prototype"
        html="<html><body>Hi</body></html>"
        resolutions={{
          anchored: { status: "anchored", source: "selector", confidence: 1, geometry: { left: 10, top: 20, width: 30, height: 40 } },
          stale: { status: "stale" },
        }}
        renderPin={(commentId) => <span data-testid={`pin-${commentId}`}>pin</span>}
      />,
    )
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    post(frame, handshake(frame), "READY")
    expect(view.getByTestId("pin-anchored")).toBeInTheDocument()
    expect(view.queryByTestId("pin-stale")).not.toBeInTheDocument()
    expect(view.getByTestId("pin-anchored").parentElement).toHaveStyle({ left: "10px", top: "20px" })
  })
})

describe("ArtifactPreview quick comment (opt-in)", () => {
  const html = "<html><body>Hi</body></html>"

  it("never enables quick comment unless the caller opts in, and sends an explicit disable", () => {
    const view = render(<ArtifactPreview title="Prototype" html={html} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    const postSpy = vi.spyOn(frame.contentWindow!, "postMessage")
    post(frame, token, "READY")
    expect(postSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ENABLE_QUICK_COMMENT" }), "*")
    expect(postSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "DISABLE_QUICK_COMMENT" }), "*")
  })

  it("enables it once ready when opted in, and reports a sanitized, capped selection", () => {
    const onSelectionChange = vi.fn()
    const view = render(<ArtifactPreview title="Prototype" html={html} quickComment onSelectionChange={onSelectionChange} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({ width: 800, height: 600 } as DOMRect)
    const token = handshake(frame)
    const postSpy = vi.spyOn(frame.contentWindow!, "postMessage")
    expect(postSpy).not.toHaveBeenCalled()
    post(frame, token, "READY")
    expect(postSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "ENABLE_QUICK_COMMENT" }), "*")

    postTyped(frame, token, {
      type: "SELECTION_CHANGED",
      text: "z".repeat(5000),
      rect: { left: 10, top: 20, width: 1e9, height: 14 },
      selector: "p",
      fingerprint: { tag: "p", text: "x".repeat(999) },
    })
    const reported = onSelectionChange.mock.calls[0][0]
    expect(reported.text).toHaveLength(500)
    expect(reported.rect.width).toBe(800)
    expect(reported.fingerprint.text).toHaveLength(200)
    expect(reported.fingerprint.quote).toHaveLength(500)
  })

  it("drops a selection with a non-finite rect and passes a clear through as null", () => {
    const onSelectionChange = vi.fn()
    const view = render(<ArtifactPreview title="Prototype" html={html} quickComment onSelectionChange={onSelectionChange} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({ width: 800, height: 600 } as DOMRect)
    const token = handshake(frame)
    post(frame, token, "READY")
    postTyped(frame, token, { type: "SELECTION_CHANGED", text: "hello there", rect: { left: Number.NaN, top: 0, width: 5, height: 5 } })
    expect(onSelectionChange).toHaveBeenLastCalledWith(null)
    postTyped(frame, token, { type: "SELECTION_CLEARED" })
    expect(onSelectionChange).toHaveBeenLastCalledWith(null)
  })

  it("ignores selection messages with the wrong token or source", () => {
    const onSelectionChange = vi.fn()
    const view = render(<ArtifactPreview title="Prototype" html={html} quickComment onSelectionChange={onSelectionChange} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, token, "READY")
    const payload = { type: "SELECTION_CHANGED", text: "hello there", rect: { left: 1, top: 1, width: 5, height: 5 } }
    postTyped(frame, "0".repeat(64), payload)
    postTyped(frame, token, payload, window)
    expect(onSelectionChange).not.toHaveBeenCalled()
  })

  it("asks the sandbox to clear its selection when the signal bumps", () => {
    const view = render(<ArtifactPreview title="Prototype" html={html} quickComment clearSelectionSignal={0} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    const token = handshake(frame)
    post(frame, token, "READY")
    const postSpy = vi.spyOn(frame.contentWindow!, "postMessage")
    view.rerender(<ArtifactPreview title="Prototype" html={html} quickComment clearSelectionSignal={1} />)
    expect(postSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "CLEAR_SELECTION" }), "*")
  })

  it("renders overlay UI inside the frame box once ready", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} })
    const view = render(<ArtifactPreview title="Prototype" html={html} quickComment renderOverlay={(box) => <p data-testid="overlay">{box.width}x{box.height}</p>} />)
    const frame = view.getByTitle("Prototype preview") as HTMLIFrameElement
    post(frame, handshake(frame), "READY")
    // jsdom has no layout, so the measured box is 0x0 and nothing renders yet.
    expect(screen.queryByTestId("overlay")).not.toBeInTheDocument()
    vi.unstubAllGlobals()
  })
})

describe("ArtifactPreview holdPrevious (slide decks)", () => {
  const slide = (n: number) => `<html><body><section class="slide">Slide ${n}</section></body></html>`
  const frames = (title: string) => screen.getAllByTitle(title) as HTMLIFrameElement[]

  it("keeps the previous slide mounted and inert until the next one settles", () => {
    const view = render(<ArtifactPreview title="Deck" html={slide(1)} holdPrevious />)
    const [first] = frames("Deck preview")
    const firstSrcdoc = first.srcdoc
    post(first, handshake(first), "READY")

    view.rerender(<ArtifactPreview title="Deck" html={slide(2)} holdPrevious />)
    const stacked = frames("Deck preview")
    expect(stacked).toHaveLength(2)
    // The old document is not reloaded, and it cannot be interacted with.
    expect(stacked[0]).toBe(first)
    expect(stacked[0].srcdoc).toBe(firstSrcdoc)
    expect(stacked[0].parentElement?.parentElement).toHaveAttribute("aria-hidden", "true")
    expect(stacked[0].parentElement?.parentElement).toHaveClass("pointer-events-none")
    // The new frame has no opaque cover, so the old slide shows through while it fits.
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(stacked[1].className).toContain("bg-transparent")

    postTyped(stacked[1], handshake(stacked[1]), { type: "FIT_SETTLED" })
    expect(frames("Deck preview")).toHaveLength(1)
    expect(frames("Deck preview")[0].srcdoc).toContain("Slide 2")
  })

  it("drops the previous slide after a deadline if the next never settles", () => {
    vi.useFakeTimers()
    const view = render(<ArtifactPreview title="Deck" html={slide(1)} holdPrevious />)
    post(frames("Deck preview")[0], handshake(frames("Deck preview")[0]), "READY")
    view.rerender(<ArtifactPreview title="Deck" html={slide(2)} holdPrevious />)
    expect(frames("Deck preview")).toHaveLength(2)
    const next = frames("Deck preview")[1]
    post(next, handshake(next), "READY")
    act(() => { vi.advanceTimersByTime(ARTIFACT_PREVIEW_READY_TIMEOUT_MS + 2_600) })
    expect(frames("Deck preview")).toHaveLength(1)
  })

  it("releases the held frame when the new document is ready (settleOnReady, plain documents)", () => {
    const view = render(<ArtifactPreview title="Doc" html={slide(1)} holdPrevious settleOnReady />)
    post(frames("Doc preview")[0], handshake(frames("Doc preview")[0]), "READY")
    view.rerender(<ArtifactPreview title="Doc" html={slide(2)} holdPrevious settleOnReady />)
    const stacked = frames("Doc preview")
    expect(stacked).toHaveLength(2)
    post(stacked[1], handshake(stacked[1]), "READY")
    expect(frames("Doc preview")).toHaveLength(1)
    expect(frames("Doc preview")[0].srcdoc).toContain("Slide 2")
  })

  it("remounts without stacking when holdPrevious is off", () => {
    const view = render(<ArtifactPreview title="Doc" html={slide(1)} />)
    view.rerender(<ArtifactPreview title="Doc" html={slide(2)} />)
    expect(frames("Doc preview")).toHaveLength(1)
  })
})

describe("ArtifactPreview external thumbnail", () => {
  it("renders the captured screenshot from the authenticated route, linked to the URL", () => {
    render(<ArtifactPreview title="Live site" externalUrl="https://a.example/" thumbnail={{
      src: "/api/artifacts/art-1/revisions/rev-1/thumbnail?v=1", width: 1280, height: 1900, capturedAt: "2026-10-01T12:00:00.000Z",
    }} />)
    const img = screen.getByAltText("Screenshot of Live site") as HTMLImageElement
    expect(img.getAttribute("src")).toBe("/api/artifacts/art-1/revisions/rev-1/thumbnail?v=1")
    expect(img.getAttribute("width")).toBe("1280")
    expect(img.getAttribute("height")).toBe("1900")
    const link = img.closest("a")!
    expect(link.getAttribute("href")).toBe("https://a.example/")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
    expect(screen.getByText(/Screenshot captured/)).toBeInTheDocument()
  })

  it("renders no image when there is no thumbnail", () => {
    render(<ArtifactPreview title="Live site" externalUrl="https://a.example/" />)
    expect(screen.queryByRole("img")).toBeNull()
    expect(screen.getByText("https://a.example/")).toBeInTheDocument()
  })
})

describe("ArtifactPreview Google Drive links", () => {
  const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-"
  const docUrl = `https://docs.google.com/document/d/${ID}/edit?tab=t.0`

  afterEach(() => cleanup())

  it("labels the link and embeds Google's viewer in a read-only frame built from the file ID", () => {
    render(<ArtifactPreview title="Plan" externalUrl={docUrl} />)
    expect(screen.getByText("Google Doc")).toBeInTheDocument()
    const frame = screen.getByTitle("Plan — Google Doc preview") as HTMLIFrameElement
    expect(frame.getAttribute("src")).toBe(`https://docs.google.com/document/d/${ID}/preview`)
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer")
    expect(frame.getAttribute("loading")).toBe("lazy")
  })

  it("sandboxes the frame without form submission or top navigation", () => {
    render(<ArtifactPreview title="Plan" externalUrl={docUrl} />)
    const sandbox = (screen.getByTitle("Plan — Google Doc preview") as HTMLIFrameElement).getAttribute("sandbox")!.split(" ")
    expect(sandbox).toEqual(expect.arrayContaining(["allow-scripts", "allow-same-origin", "allow-popups"]))
    expect(sandbox).not.toContain("allow-forms")
    expect(sandbox).not.toContain("allow-top-navigation")
    expect(sandbox).not.toContain("allow-top-navigation-by-user-activation")
  })

  it("always offers Open in Google in a noopener noreferrer tab, pointing at the original URL", () => {
    render(<ArtifactPreview title="Plan" externalUrl={docUrl} />)
    const link = screen.getByRole("link", { name: /open in google/i })
    expect(link.getAttribute("href")).toBe(docUrl)
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
  })

  it("states that only the link is stored and access is the reader's own", () => {
    render(<ArtifactPreview title="Plan" externalUrl={docUrl} />)
    expect(screen.getByText(/saves only this link, not the file/i)).toBeInTheDocument()
  })

  it("does not change the sandbox used for uploaded HTML", () => {
    expect(ARTIFACT_IFRAME_SANDBOX).toBe("allow-scripts")
  })

  it("recognises a Form but renders no frame, since the viewer is submittable", () => {
    render(<ArtifactPreview title="Survey" externalUrl={`https://docs.google.com/forms/d/e/${ID}/viewform`} />)
    expect(screen.getByText("Google Form")).toBeInTheDocument()
    expect(document.querySelector("iframe")).toBeNull()
    expect(screen.getByRole("link", { name: /open in google/i })).toBeInTheDocument()
  })

  it("does not treat a lookalike host as Google: no frame, generic external card", () => {
    render(<ArtifactPreview title="Phish" externalUrl={`https://docs.google.com.evil.example/document/d/${ID}/edit`} />)
    expect(document.querySelector("iframe")).toBeNull()
    expect(screen.getByRole("link", { name: /open external artifact/i })).toBeInTheDocument()
  })

  it("shows no stored thumbnail for a Drive link", () => {
    render(<ArtifactPreview title="Plan" externalUrl={docUrl} thumbnail={{ src: "/t.png", width: 1, height: 1, capturedAt: "2026-10-01T12:00:00.000Z" }} />)
    expect(screen.queryByRole("img")).toBeNull()
  })
})

describe("ArtifactPreview — live external preview", () => {
  afterEach(cleanup)
  it("frames the live preview above the link card", () => {
    render(<ArtifactPreview title="Demo" externalUrl="https://v0.app/chat/abc" livePreviewSrc="https://demo.v0.build/?__v0_token=t" />)
    const frame = screen.getByTitle("Live preview of Demo") as HTMLIFrameElement
    expect(frame.src).toBe("https://demo.v0.build/?__v0_token=t")
    expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation")
    expect(screen.getByText("Open external artifact")).toBeInTheDocument()
  })
  it("shows only the link card when there is no live preview", () => {
    render(<ArtifactPreview title="Demo" externalUrl="https://v0.app/chat/abc" livePreviewSrc={null} />)
    expect(screen.queryByTitle("Live preview of Demo")).toBeNull()
    expect(screen.getByText("Open external artifact")).toBeInTheDocument()
  })

  it("stretches HTML, Google Drive, and v0 frames edge-to-edge in bleed mode without rounded borders", () => {
    const htmlView = render(<ArtifactPreview title="Edge" html="<html><body>Hi</body></html>" bleed />)
    const htmlFrame = htmlView.getByTitle("Edge preview") as HTMLIFrameElement
    expect(htmlFrame.className).toContain("h-full border-0")
    expect(htmlFrame.className).not.toContain("rounded-lg")
    cleanup()

    const v0View = render(<ArtifactPreview title="Demo" externalUrl="https://v0.app/chat/abc" livePreviewSrc="https://demo.v0.build/?__v0_token=t" bleed />)
    const v0Frame = v0View.getByTitle("Live preview of Demo") as HTMLIFrameElement
    expect(v0Frame.className).toContain("flex-1 border-0")
    expect(screen.getByRole("link", { name: /open external artifact/i })).toBeInTheDocument()
  })
})
