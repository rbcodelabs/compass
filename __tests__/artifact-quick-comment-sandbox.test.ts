// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ARTIFACT_PICK_MESSAGE_TYPES as T, ARTIFACT_PREVIEW_MESSAGE_SCOPE, injectArtifactPreviewHandshake } from "@/lib/artifact-preview-html"

/**
 * Runs the sandbox bootstrap against a fake window and the real jsdom document
 * (like artifact-preview-scroll.test.ts) to exercise quick comment as code: the
 * opt-in gate, the settled selection report, and Alt/Option-click picking.
 */
const TOKEN = "q".repeat(64)

type Sel = { text: string; rect: { left: number; top: number; width: number; height: number }; node: Node }
let currentSelection: Sel | null = null
const cleanups: Array<() => void> = []

function fakeGetSelection() {
  const s = currentSelection
  if (!s) return { rangeCount: 0, isCollapsed: true, toString: () => "" }
  return {
    rangeCount: 1,
    isCollapsed: false,
    toString: () => s.text,
    removeAllRanges: () => { currentSelection = null },
    getRangeAt: () => ({ commonAncestorContainer: s.node, startContainer: s.node, getBoundingClientRect: () => s.rect }),
  }
}

function boot() {
  const html = injectArtifactPreviewHandshake("<html><body></body></html>", TOKEN)
  const body = new DOMParser().parseFromString(html, "text/html").querySelector("script")!.textContent!
  const listeners: Record<string, Array<(event: unknown) => void>> = {}
  const parent = { postMessage: vi.fn() }
  const fakeWindow = {
    parent,
    scrollX: 0,
    scrollY: 0,
    getSelection: fakeGetSelection,
    addEventListener: (type: string, fn: (event: unknown) => void) => { (listeners[type] ??= []).push(fn) },
    removeEventListener: (type: string, fn: (event: unknown) => void) => { listeners[type] = (listeners[type] ?? []).filter((item) => item !== fn) },
  }
  new Function("window", "requestAnimationFrame", body)(fakeWindow, (fn: () => void) => fn())
  const send = (type: string) =>
    (listeners.message ?? []).forEach((fn) => fn({ source: parent, data: { scope: ARTIFACT_PREVIEW_MESSAGE_SCOPE, token: TOKEN, type } }))
  cleanups.push(() => send(T.DISABLE_QUICK_COMMENT))
  const sent = (type: string) => parent.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === type)
  return { send, sent, parent }
}

function paragraph(text: string) {
  const p = document.createElement("p")
  p.id = "intro"
  p.textContent = text
  document.body.appendChild(p)
  p.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 18, right: 310, bottom: 38, x: 10, y: 20, toJSON: () => ({}) })
  return p
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn())
  document.body.innerHTML = ""
  currentSelection = null
  vi.useRealTimers()
})

it("reports nothing until the parent opts in", () => {
  const p = paragraph("Rates updated daily")
  const { sent } = boot()
  currentSelection = { text: "Rates updated", rect: { left: 12, top: 22, width: 90, height: 14 }, node: p.firstChild! }
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CHANGED)).toHaveLength(0)
})

it("reports a settled selection with its element anchor and quote, once", () => {
  const p = paragraph("Rates updated daily")
  const { send, sent } = boot()
  send(T.ENABLE_QUICK_COMMENT)
  currentSelection = { text: "Rates   updated", rect: { left: 12, top: 22, width: 90, height: 14 }, node: p.firstChild! }
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  const [report] = sent(T.SELECTION_CHANGED)
  expect(report).toMatchObject({ text: "Rates updated", selector: "#intro", rect: { left: 12, top: 22, width: 90, height: 14 } })
  expect(report.fingerprint).toMatchObject({ tag: "p", quote: "Rates updated" })
  // The same selection settling again is not re-reported.
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CHANGED)).toHaveLength(1)
})

it("waits for the mouse button to come up so a drag does not flicker the pill", () => {
  const p = paragraph("Rates updated daily")
  const { send, sent } = boot()
  send(T.ENABLE_QUICK_COMMENT)
  document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
  currentSelection = { text: "Rates updated", rect: { left: 12, top: 22, width: 90, height: 14 }, node: p.firstChild! }
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CHANGED)).toHaveLength(0)
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CHANGED)).toHaveLength(1)
})

it("reports the selection clearing, and ignores a selection that is too short", () => {
  const p = paragraph("Rates updated daily")
  const { send, sent } = boot()
  send(T.ENABLE_QUICK_COMMENT)
  currentSelection = { text: "Ra", rect: { left: 12, top: 22, width: 20, height: 14 }, node: p.firstChild! }
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CHANGED)).toHaveLength(0)
  currentSelection = { text: "Rates updated", rect: { left: 12, top: 22, width: 90, height: 14 }, node: p.firstChild! }
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  currentSelection = null
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CLEARED)).toHaveLength(1)
})

it("caps the selected text it sends", () => {
  const long = "word ".repeat(400)
  const p = paragraph(long)
  const { send, sent } = boot()
  send(T.ENABLE_QUICK_COMMENT)
  currentSelection = { text: long, rect: { left: 12, top: 22, width: 90, height: 14 }, node: p.firstChild! }
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CHANGED)[0].text.length).toBeLessThanOrEqual(500)
})

it("does not report a selection made inside a form field", () => {
  const input = document.createElement("input")
  document.body.appendChild(input)
  input.focus()
  const p = paragraph("Rates updated daily")
  const { send, sent } = boot()
  send(T.ENABLE_QUICK_COMMENT)
  currentSelection = { text: "Rates updated", rect: { left: 12, top: 22, width: 90, height: 14 }, node: p.firstChild! }
  document.dispatchEvent(new Event("selectionchange"))
  vi.advanceTimersByTime(500)
  expect(sent(T.SELECTION_CHANGED)).toHaveLength(0)
})

it("Alt-click picks the element, swallows the click and reports its geometry", () => {
  const button = document.createElement("button")
  button.id = "cta"
  button.textContent = "Buy now"
  const onPageClick = vi.fn()
  button.addEventListener("click", onPageClick)
  document.body.appendChild(button)
  button.getBoundingClientRect = () => ({ left: 5, top: 50, width: 40, height: 20, right: 45, bottom: 70, x: 5, y: 50, toJSON: () => ({}) })
  const { send, sent } = boot()
  send(T.ENABLE_QUICK_COMMENT)

  const event = new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true })
  button.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  expect(onPageClick).not.toHaveBeenCalled()
  const [picked] = sent(T.ELEMENT_PICKED)
  expect(picked).toMatchObject({ selector: "#cta", geometry: { left: 5, top: 50, width: 40, height: 20 } })
})

it("leaves a plain click alone, and Alt-click alone when not opted in", () => {
  const button = document.createElement("button")
  const onPageClick = vi.fn()
  button.addEventListener("click", onPageClick)
  document.body.appendChild(button)
  const { send, sent } = boot()

  button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }))
  expect(onPageClick).toHaveBeenCalledTimes(1)

  send(T.ENABLE_QUICK_COMMENT)
  const plain = new MouseEvent("click", { bubbles: true, cancelable: true })
  button.dispatchEvent(plain)
  expect(plain.defaultPrevented).toBe(false)
  expect(onPageClick).toHaveBeenCalledTimes(2)
  expect(sent(T.ELEMENT_PICKED)).toHaveLength(0)

  send(T.DISABLE_QUICK_COMMENT)
  button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }))
  expect(onPageClick).toHaveBeenCalledTimes(3)
})

it("drops the page selection on CLEAR_SELECTION", () => {
  const p = paragraph("Rates updated daily")
  const { send } = boot()
  currentSelection = { text: "Rates updated", rect: { left: 12, top: 22, width: 90, height: 14 }, node: p.firstChild! }
  send(T.CLEAR_SELECTION)
  expect(currentSelection).toBeNull()
})
