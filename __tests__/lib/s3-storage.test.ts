import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { createS3Storage, getS3Client, s3ObjectKey, s3ProviderIdentity } from "@/lib/storage/s3"
import { S3StorageError } from "@/lib/storage/s3-errors"

const s3 = mockClient(S3Client)
const BUCKET = "compass-test-files"
const REQUEST_ID = "REQ1234567890SECRET"

function body(bytes: Uint8Array) {
  return {
    transformToByteArray: async () => bytes,
    transformToWebStream: () => new Response(bytes as BodyInit).body!,
  } as never
}

/** An error shaped like the SDK's: it names the bucket, key and request id, as the real ones do. */
function awsError(name: string, status: number) {
  return Object.assign(new Error(`${name}: bucket ${BUCKET} key artifacts/ws/a.html request ${REQUEST_ID}`), {
    name,
    $metadata: { httpStatusCode: status, requestId: REQUEST_ID },
  })
}

beforeEach(() => {
  s3.reset()
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", BUCKET)
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
  vi.stubEnv("VERCEL", "")
  vi.stubEnv("AWS_ROLE_ARN", "")
})
afterEach(() => vi.unstubAllEnvs())

describe("s3ObjectKey", () => {
  it("prefixes each store and does not double an existing leading segment", () => {
    expect(s3ObjectKey("artifacts", "ws/a/1.html")).toBe("artifacts/ws/a/1.html")
    expect(s3ObjectKey("artifacts", "artifacts/ws/a.html")).toBe("artifacts/ws/a.html")
    expect(s3ObjectKey("research", "research/ws/r.pdf")).toBe("research/ws/r.pdf")
    expect(s3ObjectKey("capability-packs", "p/1.tgz")).toBe("capability-packs/p/1.tgz")
    expect(s3ObjectKey("agent-sessions", "c/1.jsonl")).toBe("agent-sessions/c/1.jsonl")
    expect(s3ObjectKey("public", "feedback/ws/x")).toBe("public/feedback/ws/x")
  })

  it.each(["", "/abs", "a/../b", "..", ".", "a//b", "a/./b", "a\\b", "a\u0000b", "a\nb", "a/", "x".repeat(901)])("rejects %j", (path) => {
    expect(() => s3ObjectKey("artifacts", path)).toThrow("Invalid storage path")
  })
})

describe("backend gate", () => {
  it("builds no client and sends nothing unless COMPASS_STORAGE_BACKEND=s3", async () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    expect(() => getS3Client()).toThrow("COMPASS_STORAGE_BACKEND=s3")
    await expect(createS3Storage("artifacts").get("ws/a.html")).rejects.toThrow("COMPASS_STORAGE_BACKEND=s3")
    await expect(createS3Storage("artifacts").put("ws/a.html", new Uint8Array([1]))).rejects.toThrow("COMPASS_STORAGE_BACKEND=s3")
    expect(s3.calls()).toHaveLength(0)
  })

  it("requires a bucket when selected", () => {
    vi.stubEnv("COMPASS_S3_BUCKET", "")
    expect(() => getS3Client()).toThrow("requires COMPASS_S3_BUCKET")
  })
})

describe("s3ProviderIdentity", () => {
  it("names the provider and the bucket plus prefix of each journal store", () => {
    expect(s3ProviderIdentity("artifact")).toEqual({ provider: "s3", namespace: `${BUCKET}/artifacts/` })
    expect(s3ProviderIdentity("research")).toEqual({ provider: "s3", namespace: `${BUCKET}/research/` })
    expect(s3ProviderIdentity("feedback")).toEqual({ provider: "s3", namespace: `${BUCKET}/public/` })
  })

  it("is unavailable unless the backend is s3", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    expect(() => s3ProviderIdentity("artifact")).toThrow("COMPASS_STORAGE_BACKEND=s3")
  })
})

describe("private store: put", () => {
  it("writes private, no-store, download-only objects under the store prefix", async () => {
    s3.on(PutObjectCommand).resolves({})
    await expect(createS3Storage("artifacts").put("ws/a.html", new Uint8Array([1, 2]), "text/html")).resolves.toEqual({ pathname: "ws/a.html" })
    const [call] = s3.commandCalls(PutObjectCommand)
    expect(call!.args[0].input).toMatchObject({
      Bucket: BUCKET, Key: "artifacts/ws/a.html", ContentType: "text/html",
      CacheControl: "private, no-store", ContentDisposition: "attachment",
    })
    expect(call!.args[0].input.IfNoneMatch).toBeUndefined()
    expect(call!.args[0].input).not.toHaveProperty("ACL")
  })

  it("overwrite:false is create-only (If-None-Match: *) and reports created", async () => {
    s3.on(PutObjectCommand).resolves({})
    await expect(createS3Storage("research").put("research/ws/r.pdf", new Uint8Array([1]), "application/pdf", { overwrite: false }))
      .resolves.toEqual({ pathname: "research/ws/r.pdf", created: true })
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({ Key: "research/ws/r.pdf", IfNoneMatch: "*" })
  })

  it("an existing object (412) is left alone and reported as not created", async () => {
    s3.on(PutObjectCommand).rejects(awsError("PreconditionFailed", 412))
    await expect(createS3Storage("artifacts").put("ws/a.html", new Uint8Array([1]), "text/html", { overwrite: false }))
      .resolves.toEqual({ pathname: "ws/a.html", created: false })
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(1)
  })

  it("retries a concurrent-write conflict, then succeeds", async () => {
    s3.on(PutObjectCommand).rejectsOnce(awsError("ConditionalRequestConflict", 409)).resolves({})
    await expect(createS3Storage("artifacts").put("ws/a.html", new Uint8Array([1]), "text/html", { overwrite: false }))
      .resolves.toMatchObject({ created: true })
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(2)
  })

  it("gives up on a persistent conflict with a redacted error", async () => {
    s3.on(PutObjectCommand).rejects(awsError("ConditionalRequestConflict", 409))
    await expect(createS3Storage("artifacts").put("ws/a.html", new Uint8Array([1]), "text/html", { overwrite: false }))
      .rejects.toBeInstanceOf(S3StorageError)
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(3)
  })

  it("an invalid pathname never reaches S3", async () => {
    await expect(createS3Storage("artifacts").put("../x", new Uint8Array([1]))).rejects.toThrow("Invalid storage path")
    expect(s3.calls()).toHaveLength(0)
  })
})

describe("private store: get and getStream", () => {
  it("returns the bytes", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(new Uint8Array([7, 8, 9])) })
    expect(await createS3Storage("artifacts").get("ws/a.html")).toEqual(new Uint8Array([7, 8, 9]))
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input).toEqual({ Bucket: BUCKET, Key: "artifacts/ws/a.html" })
  })

  it("a missing object is null (404 / NoSuchKey)", async () => {
    s3.on(GetObjectCommand).rejects(awsError("NoSuchKey", 404))
    expect(await createS3Storage("artifacts").get("ws/a.html")).toBeNull()
    expect(await createS3Storage("artifacts").getStream("ws/a.html")).toBeNull()
  })

  it("access denied is NOT treated as missing: it surfaces as a misconfiguration error", async () => {
    s3.on(GetObjectCommand).rejects(awsError("AccessDenied", 403))
    const failure = await createS3Storage("artifacts").get("ws/a.html").catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(S3StorageError)
    expect(failure).toMatchObject({ code: "access-denied", status: 403 })
    await expect(createS3Storage("artifacts").getStream("ws/a.html")).rejects.toMatchObject({ code: "access-denied" })
  })

  it("streams without buffering and reports the size", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(new Uint8Array([1, 2, 3])), ContentLength: 3 })
    const result = await createS3Storage("research").getStream("research/ws/r.bin")
    expect(result?.size).toBe(3)
    const chunks: number[] = []
    const reader = result!.stream.getReader()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(...value)
    }
    expect(chunks).toEqual([1, 2, 3])
  })
})

describe("redaction", () => {
  it.each([
    ["put", () => createS3Storage("artifacts").put("ws/a.html", new Uint8Array([1])), PutObjectCommand],
    ["get", () => createS3Storage("artifacts").get("ws/a.html"), GetObjectCommand],
  ] as const)("a failed %s exposes no bucket, key, request id, status object or cause", async (_name, run, command) => {
    s3.on(command as never).rejects(awsError("InternalError", 500))
    const failure = (await run().catch((e: unknown) => e)) as S3StorageError
    expect(failure).toBeInstanceOf(S3StorageError)
    expect(failure.code).toBe("unavailable")
    const printed = [failure.message, failure.stack, JSON.stringify(failure), String(failure), (failure as { cause?: unknown }).cause].join(" ")
    expect(printed).not.toContain(BUCKET)
    expect(printed).not.toContain("ws/a.html")
    expect(printed).not.toContain(REQUEST_ID)
    expect(Object.keys(failure)).toEqual(expect.not.arrayContaining(["$metadata", "$response", "$fault"]))
    expect((failure as { cause?: unknown }).cause).toBeUndefined()
  })

  it("an access-denied message names the permission to check, not the resource", async () => {
    s3.on(GetObjectCommand).rejects(awsError("AccessDenied", 403))
    const failure = (await createS3Storage("artifacts").get("ws/a.html").catch((e: unknown) => e)) as S3StorageError
    expect(failure.message).toMatch(/permission/i)
    expect(failure.message).not.toContain(BUCKET)
  })
})

describe("deletion is not enabled", () => {
  it("del throws and sends no command at all", async () => {
    s3.on(DeleteObjectCommand).resolves({})
    s3.on(PutObjectCommand).resolves({})
    for (const store of ["artifacts", "research", "capability-packs", "agent-sessions"] as const) {
      await expect(createS3Storage(store).del("ws/a.html")).rejects.toMatchObject({ code: "deletion-disabled" })
    }
    expect(s3.calls()).toHaveLength(0)
  })
})
