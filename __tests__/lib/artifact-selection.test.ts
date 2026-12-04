import { describe, expect, it } from "vitest"
import {
  anchoredPosition,
  sanitizeFingerprint,
  sanitizeFrameSelection,
  sanitizeGeometry,
  SELECTION_SELECTOR_MAX,
  SELECTION_TEXT_MAX,
} from "@/lib/artifact-selection"

const frame = { width: 800, height: 600 }
const rect = { left: 100, top: 200, width: 120, height: 18 }

describe("sanitizeGeometry", () => {
  it("accepts a rect inside the frame", () => {
    expect(sanitizeGeometry(rect, frame)).toEqual(rect)
  })

  it("rejects non-finite, missing or negative-size values instead of repairing them", () => {
    expect(sanitizeGeometry({ ...rect, left: Number.NaN }, frame)).toBeNull()
    expect(sanitizeGeometry({ ...rect, top: Infinity }, frame)).toBeNull()
    expect(sanitizeGeometry({ ...rect, width: "120" }, frame)).toBeNull()
    expect(sanitizeGeometry({ ...rect, height: -1 }, frame)).toBeNull()
    expect(sanitizeGeometry({ left: 1, top: 1 }, frame)).toBeNull()
    expect(sanitizeGeometry(null, frame)).toBeNull()
    expect(sanitizeGeometry(rect, { width: 0, height: 0 })).toBeNull()
  })

  it("holds the rect to the frame it came from", () => {
    expect(sanitizeGeometry({ left: 1e9, top: -1e9, width: 1e9, height: 1e9 }, frame)).toEqual({ left: 1600, top: -600, width: 800, height: 600 })
  })
})

describe("sanitizeFrameSelection", () => {
  const message = { type: "SELECTION_CHANGED", text: "  the   quick brown fox ", rect, selector: "main > p", fingerprint: { tag: "p", text: "the quick brown fox", rectXRatio: 0.1 } }

  it("collapses whitespace and carries the text into the fingerprint as the quote", () => {
    const selection = sanitizeFrameSelection(message, frame)
    expect(selection?.text).toBe("the quick brown fox")
    expect(selection?.fingerprint.quote).toBe("the quick brown fox")
    expect(selection?.selector).toBe("main > p")
    expect(selection?.rect).toEqual(rect)
  })

  it("caps the selected text", () => {
    const selection = sanitizeFrameSelection({ ...message, text: "x".repeat(SELECTION_TEXT_MAX * 4) }, frame)
    expect(selection?.text).toHaveLength(SELECTION_TEXT_MAX)
    expect(selection?.fingerprint.quote).toHaveLength(SELECTION_TEXT_MAX)
  })

  it("drops a selection that is too short, not text, or has an unusable rect", () => {
    expect(sanitizeFrameSelection({ ...message, text: "ab" }, frame)).toBeNull()
    expect(sanitizeFrameSelection({ ...message, text: 42 }, frame)).toBeNull()
    expect(sanitizeFrameSelection({ ...message, rect: { ...rect, left: Number.NaN } }, frame)).toBeNull()
    expect(sanitizeFrameSelection({ ...message, rect: undefined }, frame)).toBeNull()
    expect(sanitizeFrameSelection(null, frame)).toBeNull()
  })

  it("ignores an over-long selector but keeps the selection", () => {
    const selection = sanitizeFrameSelection({ ...message, selector: "a".repeat(SELECTION_SELECTOR_MAX + 1) }, frame)
    expect(selection).not.toBeNull()
    expect(selection?.selector).toBeNull()
  })
})

describe("sanitizeFingerprint", () => {
  it("rebuilds the fingerprint field by field and bounds it", () => {
    const fingerprint = sanitizeFingerprint({ tag: "t".repeat(100), text: "x".repeat(900), rectXRatio: 99, rectYRatio: "0.5", evil: "<script>" })
    expect(fingerprint.tag).toHaveLength(40)
    expect(fingerprint.text).toHaveLength(200)
    expect(fingerprint.rectXRatio).toBe(4)
    expect(fingerprint.rectYRatio).toBeUndefined()
    expect(fingerprint).not.toHaveProperty("evil")
  })

  it("tolerates a missing or non-object fingerprint", () => {
    expect(sanitizeFingerprint(undefined)).toEqual({})
    expect(sanitizeFingerprint([1, 2])).toEqual({})
  })
})

describe("anchoredPosition", () => {
  const container = { width: 800, height: 600 }
  const size = { width: 300, height: 100 }

  it("centres under the rect", () => {
    expect(anchoredPosition({ left: 300, top: 100, width: 100, height: 20 }, container, size)).toEqual({ left: 200, top: 128 })
  })

  it("flips above when there is no room below", () => {
    const position = anchoredPosition({ left: 300, top: 560, width: 100, height: 20 }, container, size)
    expect(position.top).toBe(560 - 100 - 8)
  })

  it("never leaves the container, even for a rect scrolled off an edge", () => {
    const left = anchoredPosition({ left: -300, top: 100, width: 50, height: 20 }, container, size)
    expect(left.left).toBe(8)
    const right = anchoredPosition({ left: 790, top: 100, width: 50, height: 20 }, container, size)
    expect(right.left).toBe(800 - 300 - 8)
    const off = anchoredPosition({ left: 100, top: -500, width: 50, height: 20 }, container, size)
    expect(off.top).toBeGreaterThanOrEqual(8)
  })
})
