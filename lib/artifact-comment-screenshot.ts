// Screenshots of the element an artifact comment is about, taken inside the sandboxed
// preview and kept as evidence for whoever (person or agent) picks the comment up later.
//
// This module is the client-safe half: constants, the shape of what the sandbox reports,
// and the one URL format a comment may point at. The server half, which stores and reads
// the bytes, is lib/artifact-comment-screenshots.ts.
//
// The sandbox is untrusted (the uploaded prototype's script shares its world), so a capture
// result is rebuilt field by field and size-capped here before the parent uses it.

/** 400 KiB decoded: the same ceiling the embedded widget uses for its captures. */
export const COMMENT_SCREENSHOT_MAX_BYTES = 400 * 1024
/** The base64 data URL plus the JSON around it. The decoded check is the real gate. */
export const COMMENT_SCREENSHOT_MAX_BODY_BYTES = Math.ceil(COMMENT_SCREENSHOT_MAX_BYTES * 1.4) + 1024
/** Captures are scaled down to this width before being encoded. */
export const COMMENT_SCREENSHOT_MAX_WIDTH = 480

/** Content a browser cannot copy into a picture: it comes out blank or missing. */
export const CAPTURE_WARNINGS = ["iframe", "video", "canvas", "embed"] as const
export type CaptureWarning = (typeof CAPTURE_WARNINGS)[number]

export const CAPTURE_FAILURE_REASONS = ["unavailable", "no-element", "error", "too-large", "timeout"] as const
export type CaptureFailureReason = (typeof CAPTURE_FAILURE_REASONS)[number]

export type CaptureOutcome =
  | { status: "captured"; dataUrl: string; warnings: CaptureWarning[] }
  /** Rendered, but every pixel is the background: nothing worth attaching. */
  | { status: "blank"; warnings: CaptureWarning[] }
  | { status: "failed"; reason: CaptureFailureReason; warnings: CaptureWarning[] }

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
const UUID_EXACT = new RegExp(`^${UUID}$`, "i")
const READ_URL = new RegExp(`^/api/artifacts/(${UUID})/comment-screenshots/(${UUID})\\.jpg$`, "i")

export function isCommentScreenshotUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_EXACT.test(value)
}

/** The one URL shape a comment's `screenshotUrl` may have. Served only to members of the artifact's workspace. */
export function commentScreenshotReadUrl(artifactId: string, name: string): string {
  return `/api/artifacts/${artifactId}/comment-screenshots/${name}.jpg`
}

export function parseCommentScreenshotUrl(value: unknown): { artifactId: string; name: string } | null {
  if (typeof value !== "string") return null
  const match = READ_URL.exec(value)
  return match ? { artifactId: match[1].toLowerCase(), name: match[2].toLowerCase() } : null
}

function sanitizeWarnings(raw: unknown): CaptureWarning[] {
  if (!Array.isArray(raw)) return []
  return CAPTURE_WARNINGS.filter((warning) => raw.includes(warning))
}

const DATA_URL_PREFIX = "data:image/jpeg;base64,"

/** A `CAPTURE_RESULT` payload from the sandbox, reduced to a safe outcome. Anything unusable is a failure, never a throw. */
export function sanitizeCaptureResult(raw: unknown): CaptureOutcome {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const warnings = sanitizeWarnings(input.warnings)
  if (input.status === "blank") return { status: "blank", warnings }
  if (input.status === "captured" && typeof input.dataUrl === "string") {
    const dataUrl = input.dataUrl
    if (!dataUrl.startsWith(DATA_URL_PREFIX) || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataUrl.slice(DATA_URL_PREFIX.length))) {
      return { status: "failed", reason: "error", warnings }
    }
    const decodedBytes = Math.floor(((dataUrl.length - DATA_URL_PREFIX.length) * 3) / 4)
    if (decodedBytes > COMMENT_SCREENSHOT_MAX_BYTES) return { status: "failed", reason: "too-large", warnings }
    return { status: "captured", dataUrl, warnings }
  }
  const reason = (CAPTURE_FAILURE_REASONS as readonly string[]).includes(input.reason as string) ? (input.reason as CaptureFailureReason) : "error"
  return { status: "failed", reason, warnings }
}

const WARNING_WORDS: Record<CaptureWarning, string> = {
  iframe: "an embedded frame",
  video: "a video",
  canvas: "a canvas or chart drawn by script",
  embed: "an embedded object",
}

function listWords(warnings: CaptureWarning[]): string {
  const words = warnings.map((warning) => WARNING_WORDS[warning])
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`
}

/**
 * Plain words for the reviewer when a picture is missing or incomplete. `null` when there is
 * nothing to say. Always ends with the reassurance that the comment itself is unaffected.
 */
export function describeCaptureProblem(outcome: CaptureOutcome | null): string | null {
  if (!outcome) return null
  if (outcome.status === "captured") {
    if (outcome.warnings.length === 0) return null
    return `The picture may be incomplete: this part of the page contains ${listWords(outcome.warnings)}, which browsers cannot copy into a picture, so it can show up blank.`
  }
  if (outcome.status === "blank") {
    return outcome.warnings.length > 0
      ? `No picture was attached: it came out blank because this part of the page contains ${listWords(outcome.warnings)}, which browsers cannot copy into a picture. Your comment will post without it.`
      : "No picture was attached: it came out blank. Your comment will post without it."
  }
  const why: Record<CaptureFailureReason, string> = {
    unavailable: "the picture tool was not available",
    "no-element": "that spot could not be found on the page",
    error: "the browser could not copy it",
    "too-large": "it was too large",
    timeout: "it took too long",
  }
  const extra = outcome.warnings.length > 0 ? ` (it contains ${listWords(outcome.warnings)})` : ""
  return `No picture was attached: ${why[outcome.reason]}${extra}. Your comment will post without it.`
}
