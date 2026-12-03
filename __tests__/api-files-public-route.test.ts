import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { NextRequest } from "next/server"
import { GET, HEAD } from "@/app/api/files/public/[...key]/route"

const s3 = mockClient(S3Client)
const WS = "11111111-2222-3333-4444-555555555555"
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const KEY = `feedback/${WS}/${UUID}-photo.png`
const bytes = new Uint8Array([1, 2, 3, 4, 5])
const body = () => ({ transformToByteArray: async () => bytes, transformToWebStream: () => new Response(bytes as BodyInit).body! }) as never

function request(path = `/api/files/public/${KEY}`, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost${path}`, { headers })
}
const call = (fn: typeof GET, segments: unknown, headers?: Record<string, string>) =>
  fn(request(undefined, headers), { params: Promise.resolve({ key: segments as string[] }) })
const keySegments = (key = KEY) => key.split("/")

beforeEach(() => {
  s3.reset()
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe("backend gate: the route exists only for the S3 backend (checked in code)", () => {
  it.each(["", "blob", "gcs"])("COMPASS_STORAGE_BACKEND=%j answers 404 and never reaches S3, with a bucket configured", async (value) => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", value)
    s3.on(GetObjectCommand).resolves({ Body: body(), ContentType: "image/png" })
    for (const fn of [GET, HEAD]) {
      const response = await call(fn, keySegments())
      expect(response.status).toBe(404)
    }
    expect(s3.calls()).toHaveLength(0)
  })

  it("the bucket variable alone never turns it on", async () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    expect((await call(GET, keySegments())).status).toBe(404)
    expect(s3.calls()).toHaveLength(0)
  })
})

describe("key confinement (nothing but a server-minted key reaches S3)", () => {
  const rejected: [string, unknown][] = [
    ["empty", []],
    ["not an array", "feedback"],
    ["a .. segment", ["feedback", WS, "..", `${UUID}-photo.png`]],
    ["a . segment", ["feedback", WS, ".", `${UUID}-photo.png`]],
    ["a traversal into a private store", ["..", "artifacts", WS, "a.html"]],
    ["a private prefix", ["artifacts", WS, `${UUID}-a.png`]],
    ["research prefix", ["research", WS, `${UUID}-a.png`]],
    ["tmp prefix", ["tmp", "artifact-staging", WS, "a.html"]],
    ["no UUID (a guessable name)", ["feedback", WS, "photo.png"]],
    ["a client timestamp lead", ["feedback", WS, "1700000000000-photo.png"]],
    ["an uppercase UUID", ["feedback", WS, `${UUID.toUpperCase()}-photo.png`]],
    ["an uppercase prefix", ["Feedback", WS, `${UUID}-photo.png`]],
    ["a slash inside a segment (decoded %2f)", ["feedback", WS, `${UUID}-a/b.png`]],
    ["a backslash", ["feedback", WS, `${UUID}-a\\b.png`]],
    ["a control character", ["feedback", WS, `${UUID}-a\u0000.png`]],
    ["a percent sign left in a segment", ["feedback", WS, `${UUID}-a%2fb.png`]],
    ["an empty segment", ["feedback", "", `${UUID}-a.png`]],
    ["too many segments", ["feedback", WS, "a", "b", "c", "d", `${UUID}-a.png`]],
    ["an over-long segment", ["feedback", WS, `${UUID}-${"a".repeat(300)}`]],
    ["a non-image embed key", ["embed-feedback", "w", "s", `capture-${UUID}.svg`]],
  ]
  it.each(rejected)("404 without touching S3: %s", async (_label, segments) => {
    for (const fn of [GET, HEAD]) expect((await call(fn, segments)).status).toBe(404)
    expect(s3.calls()).toHaveLength(0)
  })

  it("a query string is never read and does not change the key", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(), ContentType: "image/png", ContentLength: 5 })
    const response = await GET(request(`/api/files/public/${KEY}?key=../../artifacts/x&download=1`), { params: Promise.resolve({ key: keySegments() }) })
    expect(response.status).toBe(200)
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input.Key).toBe(`public/${KEY}`)
  })
})

describe("serving", () => {
  it("streams an image inline, pinned to the public/ prefix, with the safety headers", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(), ContentType: "image/png", ContentLength: 5, ETag: '"abc"' })
    const response = await call(GET, keySegments())
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input).toEqual({ Bucket: "compass-test-files", Key: `public/${KEY}` })
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "content-disposition": `inline; filename="${UUID}-photo.png"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-cache",
      etag: '"abc"',
      "accept-ranges": "bytes",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-site",
    })
    expect(response.headers.get("content-security-policy")).toMatch(/^sandbox;/)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("SVG renders inline only inside the sandbox CSP; anything that is not an image downloads as an opaque type", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(), ContentType: "image/svg+xml", ContentLength: 5 })
    const svg = await call(GET, keySegments())
    expect(svg.headers.get("content-type")).toBe("image/svg+xml")
    expect(svg.headers.get("content-security-policy")).toContain("sandbox")
    for (const type of ["text/html", "application/pdf", "application/javascript", "text/html; charset=utf-8", undefined]) {
      s3.on(GetObjectCommand).resolves({ Body: body(), ContentType: type, ContentLength: 5 })
      const response = await call(GET, keySegments())
      expect(response.headers.get("content-type"), String(type)).toBe("application/octet-stream")
      expect(response.headers.get("content-disposition"), String(type)).toMatch(/^attachment;/)
    }
  })

  it("embed screenshots are cross-origin readable; every other class is same-site", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(), ContentType: "image/jpeg", ContentLength: 5 })
    const embed = await call(GET, ["embed-feedback", "ws1", "src1", `capture-${UUID}.jpg`])
    expect(embed.headers.get("cross-origin-resource-policy")).toBe("cross-origin")
    const logo = await call(GET, ["branding", `${UUID}-logo.png`])
    expect(logo.headers.get("cross-origin-resource-policy")).toBe("same-site")
  })

  it("passes a single Range to S3 and answers 206 with Content-Range; multi-range and junk are ignored", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(), ContentType: "image/png", ContentLength: 2, ContentRange: "bytes 1-2/5" })
    const partial = await call(GET, keySegments(), { range: "bytes=1-2" })
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe("bytes 1-2/5")
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input.Range).toBe("bytes=1-2")
    s3.resetHistory()
    for (const range of ["bytes=0-1,3-4", "items=0-1", "bytes=a-b", "bytes=1-2;x"]) {
      await call(GET, keySegments(), { range })
      expect(s3.commandCalls(GetObjectCommand).at(-1)!.args[0].input.Range, range).toBeUndefined()
    }
  })

  it("an unsatisfiable range is 416", async () => {
    s3.on(GetObjectCommand).rejects(Object.assign(new Error("bad range"), { name: "InvalidRange", $metadata: { httpStatusCode: 416 } }))
    expect((await call(GET, keySegments(), { range: "bytes=900-" })).status).toBe(416)
  })

  it("passes If-None-Match to S3: a match is a bodyless 304 carrying the ETag", async () => {
    s3.on(GetObjectCommand).rejects(Object.assign(new Error("not modified"), { name: "NotModified", $metadata: { httpStatusCode: 304 } }))
    const response = await call(GET, keySegments(), { "if-none-match": '"abc"' })
    expect(response.status).toBe(304)
    expect(response.headers.get("etag")).toBe('"abc"')
    expect(await response.text()).toBe("")
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input.IfNoneMatch).toBe('"abc"')
  })

  it("HEAD returns the headers and length with no body, and 304 on a matching ETag", async () => {
    s3.on(HeadObjectCommand).resolves({ ContentType: "image/png", ContentLength: 5, ETag: '"abc"' })
    const head = await call(HEAD, keySegments())
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe("5")
    expect(await head.text()).toBe("")
    expect(s3.commandCalls(HeadObjectCommand)[0]!.args[0].input.Key).toBe(`public/${KEY}`)
    expect((await call(HEAD, keySegments(), { "if-none-match": '"abc"' })).status).toBe(304)
  })

  it("a missing object is 404 for both methods", async () => {
    s3.on(GetObjectCommand).rejects(Object.assign(new Error("gone"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }))
    s3.on(HeadObjectCommand).rejects(Object.assign(new Error("gone"), { name: "NotFound", $metadata: { httpStatusCode: 404 } }))
    expect((await call(GET, keySegments())).status).toBe(404)
    expect((await call(HEAD, keySegments())).status).toBe(404)
  })
})

describe("errors are redacted and an access denial is not 'not found'", () => {
  it("a 403 from S3 is a 502 whose body and log carry no bucket, key or request id", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    s3.on(GetObjectCommand).rejects(Object.assign(new Error(`AccessDenied on compass-test-files/public/${KEY} req-ID-123`), { name: "AccessDenied", $metadata: { httpStatusCode: 403, requestId: "req-ID-123" } }))
    const response = await call(GET, keySegments())
    expect(response.status).toBe(502)
    const text = await response.text()
    const logged = JSON.stringify(log.mock.calls)
    for (const secret of ["compass-test-files", UUID, "req-ID-123"]) {
      expect(text).not.toContain(secret)
      expect(logged).not.toContain(secret)
    }
    expect(logged).toMatch(/permission/i)
  })
})
