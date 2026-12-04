import { describe, expect, it, vi } from "vitest"
import { COMMENT_SCREENSHOT_MAX_BYTES, parseCommentScreenshotUrl } from "@/lib/artifact-comment-screenshot"
import {
  CommentScreenshotError,
  commentScreenshotPathname,
  decodeCommentScreenshot,
  isStoredCommentScreenshot,
  readCommentScreenshot,
  storeCommentScreenshot,
} from "@/lib/artifact-comment-screenshots"

const WS = "99999999-2222-4333-8444-555555555555"
const OTHER_WS = "88888888-2222-4333-8444-555555555555"
const ART = "11111111-2222-4333-8444-555555555555"
const OTHER_ART = "22222222-2222-4333-8444-555555555555"
const jpegDataUrl = (bytes = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]) => `data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`

function memoryStorage() {
  const objects = new Map<string, Uint8Array>()
  return {
    objects,
    put: vi.fn(async (pathname: string, bytes: Uint8Array) => { objects.set(pathname, bytes); return { pathname, created: true } }),
    get: vi.fn(async (pathname: string) => objects.get(pathname) ?? null),
  }
}

describe("decodeCommentScreenshot", () => {
  it("decodes a JPEG", () => {
    expect([...decodeCommentScreenshot(jpegDataUrl())]).toEqual([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
  })

  it.each([
    ["a PNG", `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")}`],
    ["not a data URL", "https://example.com/a.jpg"],
    ["whitespace in the payload", "data:image/jpeg;base64,/9j/ 4AAQ"],
    ["bytes that are not a JPEG", jpegDataUrl([1, 2, 3, 4, 5, 6])],
    ["nothing", ""],
    ["a number", 5],
  ])("refuses %s", (_name, value) => {
    expect(() => decodeCommentScreenshot(value)).toThrow(CommentScreenshotError)
  })

  it("refuses oversized input with a 413 before decoding it", () => {
    const huge = `data:image/jpeg;base64,${"A".repeat(Math.ceil((COMMENT_SCREENSHOT_MAX_BYTES * 4) / 3) + 8)}`
    try {
      decodeCommentScreenshot(huge)
      throw new Error("expected a throw")
    } catch (error) {
      expect(error).toBeInstanceOf(CommentScreenshotError)
      expect((error as CommentScreenshotError).status).toBe(413)
    }
  })
})

describe("store and read", () => {
  it("stores under a key built from the resolved ids and returns a read URL for that artifact", async () => {
    const storage = memoryStorage()
    const { url } = await storeCommentScreenshot({ workspaceId: WS, artifactId: ART, dataUrl: jpegDataUrl() }, storage)
    const parsed = parseCommentScreenshotUrl(url)
    expect(parsed?.artifactId).toBe(ART)
    expect([...storage.objects.keys()]).toEqual([commentScreenshotPathname(WS, ART, parsed!.name)])
    expect(storage.put).toHaveBeenCalledWith(expect.stringMatching(/^artifact-comment-screenshots\//), expect.anything(), "image/jpeg", { overwrite: false })
  })

  it("reads back only for the same workspace and artifact", async () => {
    const storage = memoryStorage()
    const { url } = await storeCommentScreenshot({ workspaceId: WS, artifactId: ART, dataUrl: jpegDataUrl() }, storage)
    expect(await isStoredCommentScreenshot({ workspaceId: WS, artifactId: ART, screenshotUrl: url }, storage)).toBe(true)
    expect(await isStoredCommentScreenshot({ workspaceId: OTHER_WS, artifactId: ART, screenshotUrl: url }, storage)).toBe(false)
    expect(await isStoredCommentScreenshot({ workspaceId: WS, artifactId: OTHER_ART, screenshotUrl: url }, storage)).toBe(false)
    expect((await readCommentScreenshot({ workspaceId: WS, artifactId: ART, screenshotUrl: url }, storage))?.length).toBe(8)
  })

  it("never treats a URL for a file that was not stored, or in the wrong shape, as stored", async () => {
    const storage = memoryStorage()
    const never = `/api/artifacts/${ART}/comment-screenshots/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`
    expect(await isStoredCommentScreenshot({ workspaceId: WS, artifactId: ART, screenshotUrl: never }, storage)).toBe(false)
    for (const bad of ["https://tracker.example/x.png", `/api/artifacts/${ART}/comment-screenshots/../../secret.jpg`, 7, null]) {
      expect(await isStoredCommentScreenshot({ workspaceId: WS, artifactId: ART, screenshotUrl: bad }, storage)).toBe(false)
    }
    expect(storage.get).toHaveBeenCalledTimes(1)
  })

  it("treats a storage failure as not stored", async () => {
    const failing = { get: vi.fn(async () => { throw new Error("boom") }) }
    expect(await isStoredCommentScreenshot({ workspaceId: WS, artifactId: ART, screenshotUrl: `/api/artifacts/${ART}/comment-screenshots/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg` }, failing)).toBe(false)
  })
})
