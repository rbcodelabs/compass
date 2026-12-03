/**
 * Opt-in check of the S3 adapter against a real S3-compatible server (MinIO, Versity GW, ...). It exercises the real
 * client, create-only writes, the presigned PUT, and the public route handler end to end. It is skipped unless
 * COMPASS_S3_TEST_ENDPOINT is set, and it never talks to AWS. Nothing about it is required for CI.
 *
 *   COMPASS_S3_TEST_ENDPOINT=http://127.0.0.1:7070 COMPASS_S3_TEST_ACCESS_KEY=... COMPASS_S3_TEST_SECRET_KEY=... \
 *     pnpm exec vitest run __tests__/s3-compatible-server.integration.test.ts
 */
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { CreateBucketCommand, HeadBucketCommand } from "@aws-sdk/client-s3"

const endpoint = process.env.COMPASS_S3_TEST_ENDPOINT
const bucket = `compass-itest-${randomUUID().slice(0, 8)}`
const WS = randomUUID()

describe.skipIf(!endpoint)("S3 adapter against an S3-compatible server", () => {
  beforeAll(async () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
    vi.stubEnv("COMPASS_S3_BUCKET", bucket)
    vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
    vi.stubEnv("COMPASS_S3_FORCE_PATH_STYLE", "1")
    vi.stubEnv("AWS_ENDPOINT_URL_S3", endpoint!)
    vi.stubEnv("AWS_ACCESS_KEY_ID", process.env.COMPASS_S3_TEST_ACCESS_KEY ?? "")
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", process.env.COMPASS_S3_TEST_SECRET_KEY ?? "")
    vi.stubEnv("AWS_PROFILE", "")
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", "/dev/null")
    vi.stubEnv("AWS_CONFIG_FILE", "/dev/null")
    const { getS3Client } = await import("@/lib/storage/s3")
    const { client } = getS3Client()
    await client.send(new CreateBucketCommand({ Bucket: bucket }))
    await client.send(new HeadBucketCommand({ Bucket: bucket }))
  })
  afterAll(() => vi.unstubAllEnvs())

  it("create-only writes: first creates, second leaves the original; reads and streams round-trip; a missing key is null", async () => {
    const { createS3Storage } = await import("@/lib/storage/s3")
    const store = createS3Storage("artifacts")
    const path = `${WS}/a.html`
    expect(await store.put(path, new Uint8Array([1, 2, 3]), "text/html", { overwrite: false })).toEqual({ pathname: path, created: true })
    expect(await store.put(path, new Uint8Array([9]), "text/html", { overwrite: false })).toEqual({ pathname: path, created: false })
    expect(await store.get(path)).toEqual(new Uint8Array([1, 2, 3]))
    const streamed = await store.getStream(path)
    expect(streamed?.size).toBe(3)
    expect(await store.get(`${WS}/missing.html`)).toBeNull()
  })

  it("a presigned PUT stores exactly the pinned object, once, and refuses a different body, type or a replay", async () => {
    const { createPresignedUpload, createS3Storage } = await import("@/lib/storage/s3")
    const body = new Uint8Array(1024).fill(7)
    const target = await createPresignedUpload({ store: "artifacts", pathname: `artifact-staging/${WS}/${randomUUID()}.html`, contentType: "text/html", fileSize: body.byteLength, expiresInSeconds: 300 })
    const put = (headers: Record<string, string>, bytes: Uint8Array) => fetch(target.url, { method: "PUT", headers, body: bytes as BodyInit })

    expect((await put({ ...target.headers, "Content-Type": "text/plain" }, body)).status, "wrong content type").toBeGreaterThanOrEqual(400)
    expect((await put(target.headers, new Uint8Array(2048))).status, "longer body").toBeGreaterThanOrEqual(400)
    const withoutCreateOnly = Object.fromEntries(Object.entries(target.headers).filter(([name]) => name !== "If-None-Match"))
    expect((await put(withoutCreateOnly, body)).status, "create-only header omitted").toBeGreaterThanOrEqual(400)

    expect((await put(target.headers, body)).status, "the pinned upload").toBe(200)
    expect((await put(target.headers, body)).status, "replay of the same URL").toBeGreaterThanOrEqual(400)

    const key = new URL(target.url).pathname
    expect(key).toContain("/tmp/artifact-staging/")
    const stored = await createS3Storage("artifacts").get(`artifact-staging/${WS}/${key.split("/").pop()}`)
    expect(stored?.byteLength).toBe(1024)
  })

  it("the public store and the public route serve a file, honor Range, HEAD and If-None-Match, and 404 anything else", async () => {
    const { s3PublicFileStore } = await import("@/lib/storage/s3-public-store")
    const { GET, HEAD } = await import("@/app/api/files/public/[...key]/route")
    const { NextRequest } = await import("next/server")
    const { url } = await s3PublicFileStore.put(`feedback/${WS}/${Date.now()}-a.png`, new Uint8Array([1, 2, 3, 4, 5]), { contentType: "image/png" })
    const segments = url.slice("/api/files/public/".length).split("/")
    const call = (fn: typeof GET, headers: Record<string, string> = {}) =>
      fn(new NextRequest(`http://localhost${url}`, { headers }), { params: Promise.resolve({ key: segments }) })

    const full = await call(GET)
    expect(full.status).toBe(200)
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5]))
    expect(full.headers.get("content-type")).toBe("image/png")
    const etag = full.headers.get("etag")
    expect((await call(GET, { range: "bytes=1-2" })).status).toBe(206)
    expect((await call(HEAD)).status).toBe(200)
    if (etag) expect((await call(GET, { "if-none-match": etag })).status).toBe(304)
    const missing = await GET(new NextRequest("http://localhost/x"), { params: Promise.resolve({ key: ["feedback", WS, `${randomUUID()}-nope.png`] }) })
    expect(missing.status).toBe(404)
    const traversal = await GET(new NextRequest("http://localhost/x"), { params: Promise.resolve({ key: ["feedback", WS, "..", "x"] }) })
    expect(traversal.status).toBe(404)
  })
})
