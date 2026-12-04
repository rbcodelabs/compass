import { describe, expect, it } from "vitest"
import {
  COMMENT_SCREENSHOT_MAX_BYTES,
  commentScreenshotReadUrl,
  describeCaptureProblem,
  parseCommentScreenshotUrl,
  sanitizeCaptureResult,
} from "@/lib/artifact-comment-screenshot"

const A = "11111111-2222-4333-8444-555555555555"
const N = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRg=="

describe("screenshot URLs", () => {
  it("round-trips the one URL shape comments may carry", () => {
    expect(parseCommentScreenshotUrl(commentScreenshotReadUrl(A, N))).toEqual({ artifactId: A, name: N })
  })

  it.each([
    "https://tracker.example/pixel.png",
    `//evil.example/api/artifacts/${A}/comment-screenshots/${N}.jpg`,
    `/api/artifacts/${A}/comment-screenshots/${N}.png`,
    `/api/artifacts/${A}/comment-screenshots/../${N}.jpg`,
    `/api/artifacts/${A}/comment-screenshots/${N}.jpg?x=1`,
    `/api/artifacts/${A}/comment-screenshots/${N}.jpg#frag`,
    `/api/artifacts/not-a-uuid/comment-screenshots/${N}.jpg`,
    `https://compass.example/api/artifacts/${A}/comment-screenshots/${N}.jpg`,
    "",
    null,
    42,
  ])("rejects %s", (value) => {
    expect(parseCommentScreenshotUrl(value)).toBeNull()
  })
})

describe("sanitizeCaptureResult", () => {
  it("accepts a JPEG data URL and keeps only known warnings", () => {
    expect(sanitizeCaptureResult({ status: "captured", dataUrl: JPEG, warnings: ["iframe", "nope", "video"] })).toEqual({ status: "captured", dataUrl: JPEG, warnings: ["iframe", "video"] })
  })

  it("rejects anything that is not a base64 JPEG data URL", () => {
    for (const dataUrl of ["data:image/png;base64,AAAA", "javascript:alert(1)", "data:image/jpeg;base64,AA AA", "data:image/jpeg;base64,", 7]) {
      expect(sanitizeCaptureResult({ status: "captured", dataUrl })).toEqual({ status: "failed", reason: "error", warnings: [] })
    }
  })

  it("caps the decoded size", () => {
    const big = `data:image/jpeg;base64,${"A".repeat(Math.ceil((COMMENT_SCREENSHOT_MAX_BYTES * 4) / 3) + 8)}`
    expect(sanitizeCaptureResult({ status: "captured", dataUrl: big })).toEqual({ status: "failed", reason: "too-large", warnings: [] })
  })

  it("passes blank and failures through and defaults unknowns to a plain error", () => {
    expect(sanitizeCaptureResult({ status: "blank", warnings: ["canvas"] })).toEqual({ status: "blank", warnings: ["canvas"] })
    expect(sanitizeCaptureResult({ status: "failed", reason: "timeout" })).toEqual({ status: "failed", reason: "timeout", warnings: [] })
    expect(sanitizeCaptureResult({ status: "failed", reason: "<script>" })).toEqual({ status: "failed", reason: "error", warnings: [] })
    expect(sanitizeCaptureResult(null)).toEqual({ status: "failed", reason: "error", warnings: [] })
    expect(sanitizeCaptureResult({ status: "captured" })).toEqual({ status: "failed", reason: "error", warnings: [] })
  })
})

describe("describeCaptureProblem", () => {
  it("is silent for a clean capture and before there is an outcome", () => {
    expect(describeCaptureProblem(null)).toBeNull()
    expect(describeCaptureProblem({ status: "captured", dataUrl: JPEG, warnings: [] })).toBeNull()
  })

  it("names what browsers cannot copy, in plain words", () => {
    expect(describeCaptureProblem({ status: "blank", warnings: ["iframe"] })).toBe("No picture was attached: it came out blank because this part of the page contains an embedded frame, which browsers cannot copy into a picture. Your comment will post without it.")
    expect(describeCaptureProblem({ status: "blank", warnings: ["video", "canvas", "iframe"] })).toContain("a video, a canvas or chart drawn by script and an embedded frame")
    expect(describeCaptureProblem({ status: "blank", warnings: [] })).toBe("No picture was attached: it came out blank. Your comment will post without it.")
    expect(describeCaptureProblem({ status: "captured", dataUrl: JPEG, warnings: ["video"] })).toMatch(/may be incomplete.*a video/)
  })

  it("explains each failure and always says the comment is unaffected", () => {
    for (const reason of ["unavailable", "no-element", "error", "too-large", "timeout"] as const) {
      expect(describeCaptureProblem({ status: "failed", reason, warnings: [] })).toMatch(/^No picture was attached: .*Your comment will post without it\.$/)
    }
  })
})
