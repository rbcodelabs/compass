/**
 * Ownership of feedback attachments on the S3 backend (lib/feedback-attachment-ownership.ts). This phase only teaches
 * parseOwnedFeedbackKey and the reference scan the S3 key shape. Nothing here adds a way to delete an S3 object: the guarded
 * release hands the store a canonical route URL and the S3 store refuses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { findReferencedFeedbackKeys, parseOwnedFeedbackKey, releaseOwnedFeedbackBlobs } from "@/lib/feedback-attachment-ownership"
import { s3PublicFileStore } from "@/lib/storage/s3-public-store"

const s3 = mockClient(S3Client)
const WS = "aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb"
const OTHER_WS = "cccccccc-2222-4222-8222-dddddddddddd"
const FILE = "0f8fad5b-d9cb-469f-a165-70867728950e-shot.png"
const route = (ws = WS, name = FILE) => `/api/files/public/feedback/${ws}/${name}`
const HOST = "fixture.public.blob.vercel-storage.com"

function s3On(on = true) {
  vi.stubEnv("COMPASS_STORAGE_BACKEND", on ? "s3" : "")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
}

beforeEach(() => {
  s3.reset()
  s3On()
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fixture_test")
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("parseOwnedFeedbackKey: S3 route form", () => {
  it("accepts the exact route form in this workspace's namespace and returns the key", () => {
    expect(parseOwnedFeedbackKey(route(), WS)).toBe(`feedback/${WS}/${FILE}`)
    expect(parseOwnedFeedbackKey(route(WS, `0f8fad5b-d9cb-469f-a165-70867728950e-${"a".repeat(64)}`), WS)).toBe(`feedback/${WS}/0f8fad5b-d9cb-469f-a165-70867728950e-${"a".repeat(64)}`)
  })

  const rejects: [string, unknown][] = [
    ["another workspace's namespace", route(OTHER_WS)],
    ["an uppercase workspace id in the URL", route(WS.toUpperCase())],
    ["an uppercase route prefix", `/API/FILES/PUBLIC/feedback/${WS}/${FILE}`],
    ["an uppercase store segment", `/api/files/public/Feedback/${WS}/${FILE}`],
    ["an uppercase UUID lead (case-sensitive shape)", route(WS, FILE.replace("0f8fad5b", "0F8FAD5B"))],
    ["a timestamp lead (not a server-minted UUID)", route(WS, "1700000000000-shot.png")],
    ["no lead at all", route(WS, "shot.png")],
    ["a query string", `${route()}?download=1`],
    ["an empty query marker", `${route()}?`],
    ["a fragment", `${route()}#x`],
    ["an absolute URL on the app host", `https://app.example.com${route()}`],
    ["a protocol-relative URL", `//evil.example${route()}`],
    ["a missing leading slash", route().slice(1)],
    ["a doubled slash", route().replace("/public/", "/public//")],
    ["a .. segment", `/api/files/public/feedback/${WS}/../${OTHER_WS}/${FILE}`],
    ["a . segment", `/api/files/public/feedback/${WS}/./${FILE}`],
    ["an encoded slash", route(WS, FILE.replace("-shot", "%2Fshot"))],
    ["an encoded dot", route(WS, "%2e%2e")],
    ["an encoded backslash", route(WS, FILE.replace("-shot", "%5Cshot"))],
    ["an encoded NUL", route(WS, `${FILE}%00`)],
    ["a literal backslash", route(WS, FILE.replace("-shot", "\\shot"))],
    ["an extra path segment", `/api/files/public/feedback/${WS}/sub/${FILE}`],
    ["a filename over 255 characters", route(WS, `0f8fad5b-d9cb-469f-a165-70867728950e-${"x".repeat(256)}`)],
    ["an empty filename", `/api/files/public/feedback/${WS}/`],
    ["another valid public prefix: embed screenshots", `/api/files/public/embed-feedback/${WS}/src1/capture-0f8fad5b-d9cb-469f-a165-70867728950e.png`],
    ["another valid public prefix: branding", `/api/files/public/branding/${FILE}`],
    ["a private store prefix", `/api/files/public/artifacts/${WS}/a.html`],
    ["a different route", `/api/files/private/feedback/${WS}/${FILE}`],
    ["leading whitespace", ` ${route()}`],
    ["trailing whitespace", `${route()} `],
    ["a trailing newline", `${route()}\n`],
    ["an embedded tab", route(WS, FILE.replace("-shot", "\tshot"))],
    ["a non-string", 42],
  ]
  it.each(rejects)("rejects %s", (_label, url) => {
    expect(parseOwnedFeedbackKey(url as string, WS)).toBeNull()
  })

  it("rejects a workspace id that is not a lowercase UUID, whatever the URL says", () => {
    expect(parseOwnedFeedbackKey(route(WS.toUpperCase()), WS.toUpperCase())).toBeNull()
    expect(parseOwnedFeedbackKey(route(), "ws-1")).toBeNull()
  })

  it("owns nothing in route form unless the backend is s3 (unset, blob, or any other value)", () => {
    for (const value of ["", "blob", "gcs"]) {
      vi.stubEnv("COMPASS_STORAGE_BACKEND", value)
      expect(parseOwnedFeedbackKey(route(), WS)).toBeNull()
    }
    // A bucket alone does not turn it on either.
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
    expect(parseOwnedFeedbackKey(route(), WS)).toBeNull()
  })

  it("does not need the Blob store: route form is owned with no Blob token", () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "")
    expect(parseOwnedFeedbackKey(route(), WS)).toBe(`feedback/${WS}/${FILE}`)
  })

  it("Blob store URLs are parsed exactly as before, with or without the S3 backend", () => {
    const blobUrl = `https://${HOST}/feedback/${WS}/1700000000000-shot.png`
    expect(parseOwnedFeedbackKey(blobUrl, WS)).toBe(`feedback/${WS}/1700000000000-shot.png`)
    s3On(false)
    expect(parseOwnedFeedbackKey(blobUrl, WS)).toBe(`feedback/${WS}/1700000000000-shot.png`)
    expect(parseOwnedFeedbackKey(`https://${HOST}/feedback/${OTHER_WS}/a.png`, WS)).toBeNull()
  })
})

function prismaWith(rows: { id: string; url: string }[]) {
  return { prisma: { $queryRaw: vi.fn(async () => rows) } as never }
}

describe("findReferencedFeedbackKeys: S3 route rows", () => {
  const key = (name: string) => `feedback/${WS}/${name}`
  const A = "0f8fad5b-d9cb-469f-a165-70867728950e-a.png"
  const B = "1f8fad5b-d9cb-469f-a165-70867728950e-b.png"

  it("a route-form row still referencing a key keeps it, and only it", async () => {
    const { prisma } = prismaWith([{ id: "1", url: route(WS, A) }])
    expect([...(await findReferencedFeedbackKeys(prisma, WS, [key(A), key(B)]))]).toEqual([key(A)])
  })

  it("an absolute URL on any host that points at the public route names the same key", async () => {
    const { prisma } = prismaWith([{ id: "1", url: `https://app.example.com${route(WS, B)}` }])
    expect([...(await findReferencedFeedbackKeys(prisma, WS, [key(A), key(B)]))]).toEqual([key(B)])
  })

  it("a query, a fragment or an uppercase route row still protects its key", async () => {
    const { prisma } = prismaWith([
      { id: "1", url: `${route(WS, A)}?download=1` },
      { id: "2", url: `${route(WS, B)}#top` },
    ])
    expect([...(await findReferencedFeedbackKeys(prisma, WS, [key(A), key(B)]))].sort()).toEqual([key(A), key(B)].sort())
  })

  it("a Blob row and a route row both count", async () => {
    const { prisma } = prismaWith([
      { id: "1", url: `https://${HOST}/feedback/${WS}/1700000000000-x.png` },
      { id: "2", url: route(WS, A) },
    ])
    const candidates = [key("1700000000000-x.png"), key(A), key(B)]
    expect([...(await findReferencedFeedbackKeys(prisma, WS, candidates))].sort()).toEqual([key("1700000000000-x.png"), key(A)].sort())
  })

  it.each([["a relative value that is not the route form", `/other/feedback/${WS}/${A}`], ["a value that cannot be decoded", `${route(WS, A)}%E0%A4%A`]])(
    "%s cannot be attributed to one key, so it protects every key (fail closed)", async (_label, url) => {
      const { prisma } = prismaWith([{ id: "1", url }])
      expect([...(await findReferencedFeedbackKeys(prisma, WS, [key(A), key(B)]))].sort()).toEqual([key(A), key(B)].sort())
    },
  )

  it("no row, no reference", async () => {
    const { prisma } = prismaWith([])
    expect([...(await findReferencedFeedbackKeys(prisma, WS, [key(A)]))]).toEqual([])
  })
})

describe("release on the S3 backend adds no delete behavior", () => {
  function production() {
    vi.stubEnv("COMPASS_ENV", "production")
    vi.stubEnv("VERCEL_ENV", "")
  }
  const urls = [route(WS, "0f8fad5b-d9cb-469f-a165-70867728950e-a.png"), route(OTHER_WS), `https://evil.example${route()}`]

  it("with the delete flag off it only logs 'would delete' for this workspace's route-form keys", async () => {
    production()
    vi.stubEnv("FEEDBACK_ATTACHMENT_BLOB_DELETE_ENABLED", "")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    const { prisma } = prismaWith([])
    const result = await releaseOwnedFeedbackBlobs(prisma, WS, urls)
    expect(result).toEqual({ deleted: 0, kept: 2, dryRun: 1, failed: 0 })
    expect(JSON.stringify(info.mock.calls)).toContain(`feedback/${WS}/0f8fad5b-d9cb-469f-a165-70867728950e-a.png`)
    expect(s3.calls()).toHaveLength(0)
  })

  it("with the flag ON the real S3 store refuses: the file is counted as leaked, and no S3 command of any kind is sent", async () => {
    production()
    vi.stubEnv("FEEDBACK_ATTACHMENT_BLOB_DELETE_ENABLED", "1")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    s3.on(DeleteObjectCommand).resolves({})
    s3.on(PutObjectCommand).resolves({})
    const { prisma } = prismaWith([])
    const result = await releaseOwnedFeedbackBlobs(prisma, WS, urls)
    expect(result).toEqual({ deleted: 0, kept: 2, dryRun: 0, failed: 1 })
    expect(warn.mock.calls.some((call) => String(call[1]).includes("leaked"))).toBe(true)
    expect(s3.calls()).toHaveLength(0)
  })

  it("the store is handed the canonical URL of the shape that was stored: route for a route URL, store URL for a store URL", async () => {
    production()
    vi.stubEnv("FEEDBACK_ATTACHMENT_BLOB_DELETE_ENABLED", "1")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const blobLookalike = `https://${HOST}/feedback/${WS}/0f8fad5b-d9cb-469f-a165-70867728950e-legacy.png` // a Blob key that also looks like an S3 key
    const deleteSpy = vi.spyOn(s3PublicFileStore, "delete")
    const { prisma } = prismaWith([])
    await releaseOwnedFeedbackBlobs(prisma, WS, [route(), blobLookalike])
    expect(deleteSpy.mock.calls.map((call) => call[0][0]).sort()).toEqual([blobLookalike, route()].sort())
  })

  it("a key still referenced elsewhere is kept before any provider is reached", async () => {
    production()
    vi.stubEnv("FEEDBACK_ATTACHMENT_BLOB_DELETE_ENABLED", "1")
    const { prisma } = prismaWith([{ id: "x", url: urls[0]! }])
    const result = await releaseOwnedFeedbackBlobs(prisma, WS, [urls[0]!])
    expect(result).toEqual({ deleted: 0, kept: 1, dryRun: 0, failed: 0 })
    expect(s3.calls()).toHaveLength(0)
  })
})
