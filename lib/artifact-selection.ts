// Quick comment on an artifact: a text selection inside the sandboxed frame, or an
// Alt/Option-click on an element, becomes an anchored comment without entering the
// "Leave feedback" picker mode.
//
// The sandbox only ever *reports* what the reviewer selected. Everything it sends is
// untrusted (the uploaded prototype's own script shares its world), so the parent
// rebuilds each value field by field and caps it here before anything renders.

import type { ElementFingerprint, LiveElementGeometry } from "@/lib/artifact-anchor-match"

/** Longest selected text the parent accepts and stores as the comment's quote. */
export const SELECTION_TEXT_MAX = 500
/** Shortest selection worth offering a comment for. */
export const SELECTION_TEXT_MIN = 3
export const SELECTION_SELECTOR_MAX = 1000
const FINGERPRINT_TAG_MAX = 40
const FINGERPRINT_TEXT_MAX = 200

export type FrameSelection = {
  /** Selected text, whitespace-collapsed and capped at SELECTION_TEXT_MAX. */
  text: string
  /** Where the selection sits, in the frame wrapper's own CSS pixels. */
  rect: LiveElementGeometry
  selector: string | null
  fingerprint: ElementFingerprint
}

type Size = { width: number; height: number }

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * A geometry the sandbox reported, held to the frame it came from: finite numbers
 * only, no wider or taller than the frame, and its origin no further outside the
 * frame than one frame-length (an element scrolled out of view). Anything else is
 * rejected rather than repaired, so a hostile frame cannot place UI where it likes.
 */
export function sanitizeGeometry(raw: unknown, frame: Size): LiveElementGeometry | null {
  if (!raw || typeof raw !== "object") return null
  const input = raw as Record<string, unknown>
  const left = finite(input.left)
  const top = finite(input.top)
  const width = finite(input.width)
  const height = finite(input.height)
  if (left === null || top === null || width === null || height === null) return null
  if (frame.width <= 0 || frame.height <= 0) return null
  if (width < 0 || height < 0) return null
  return {
    left: clamp(left, -frame.width, frame.width * 2),
    top: clamp(top, -frame.height, frame.height * 2),
    width: Math.min(width, frame.width),
    height: Math.min(height, frame.height),
  }
}

/** A fingerprint the sandbox reported, rebuilt field by field with every string and ratio bounded. */
export function sanitizeFingerprint(raw: unknown, quote?: string): ElementFingerprint {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const str = (key: string, max: number) => (typeof input[key] === "string" ? (input[key] as string).slice(0, max) : undefined)
  const ratio = (key: string) => {
    const value = finite(input[key])
    return value === null ? undefined : clamp(value, -1, 4)
  }
  return {
    tag: str("tag", FINGERPRINT_TAG_MAX),
    text: str("text", FINGERPRINT_TEXT_MAX),
    rectXRatio: ratio("rectXRatio"),
    rectYRatio: ratio("rectYRatio"),
    rectWRatio: ratio("rectWRatio"),
    rectHRatio: ratio("rectHRatio"),
    ...(quote ? { quote } : {}),
  }
}

/** A CSS selector the sandbox reported, or null when it is missing or over the length cap. */
export function sanitizeSelector(raw: unknown): string | null {
  return typeof raw === "string" && raw.length > 0 && raw.length <= SELECTION_SELECTOR_MAX ? raw : null
}

/** A `SELECTION_CHANGED` message from the sandbox, or null when any part of it is unusable. */
export function sanitizeFrameSelection(raw: unknown, frame: Size): FrameSelection | null {
  if (!raw || typeof raw !== "object") return null
  const input = raw as Record<string, unknown>
  if (typeof input.text !== "string") return null
  const text = input.text.replace(/\s+/g, " ").trim().slice(0, SELECTION_TEXT_MAX)
  if (text.length < SELECTION_TEXT_MIN) return null
  const rect = sanitizeGeometry(input.rect, frame)
  if (!rect) return null
  return { text, rect, selector: sanitizeSelector(input.selector), fingerprint: sanitizeFingerprint(input.fingerprint, text) }
}

export const SELECTION_PILL_HEIGHT = 36
export const SELECTION_PILL_WIDTH = 190
export const COMPOSER_WIDTH = 320
export const COMPOSER_HEIGHT = 190
const GAP = 8
const MARGIN = 8

/**
 * Where a floating element of `size` goes relative to `rect` inside a container:
 * centred under the rect, flipped above it when there is no room below, and always
 * fully inside the container. Returns the element's top-left corner.
 */
export function anchoredPosition(
  rect: LiveElementGeometry,
  container: Size,
  size: Size,
): { left: number; top: number } {
  const centre = rect.left + rect.width / 2
  const left = clamp(centre - size.width / 2, MARGIN, Math.max(MARGIN, container.width - size.width - MARGIN))
  const below = rect.top + rect.height + GAP
  const above = rect.top - size.height - GAP
  let top = below + size.height + MARGIN <= container.height ? below : above >= MARGIN ? above : below
  top = clamp(top, MARGIN, Math.max(MARGIN, container.height - size.height - MARGIN))
  return { left, top }
}
