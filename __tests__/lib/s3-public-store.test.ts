import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { isPublicFileKey } from "@/lib/public-file-keys"
import { publicKeyForPathname, s3PublicFileStore } from "@/lib/storage/s3-public-store"

const s3 = mockClient(S3Client)
function body(bytes: Uint8Array) {
  return {
    transformToByteArray: async () => bytes,
    transformToWebStream: () => new Response(bytes as BodyInit).body!,
  } as never
}
const WS = "11111111-2222-3333-4444-555555555555"
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/

beforeEach(() => {
  s3.reset()
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
})
afterEach(() => vi.unstubAllEnvs())

describe("publicKeyForPathname", () => {
  it("replaces a timestamp lead with a fresh UUID and sanitizes the name", () => {
    const key = publicKeyForPathname(`feedback/${WS}/1700000000000-my photo (1).png`)
    expect(key).toMatch(new RegExp(`^feedback/${WS}/${UUID_RE.source}-my_photo__1_.png$`))
    expect(isPublicFileKey(key)).toBe(true)
  })

  it("never keeps a caller-supplied UUID: the unguessable part is always server-minted", () => {
    const key = publicKeyForPathname(`feedback/${WS}/${UUID}-a.png`)
    expect(key).not.toContain(UUID)
    expect(isPublicFileKey(key)).toBe(true)
    expect(publicKeyForPathname(`feedback/${WS}/${UUID}-a.png`)).not.toBe(key)
  })

  it("client-chosen names cannot add path segments or traversal", () => {
    // A slash in the name makes extra segments, which no key shape allows: refused, never stored.
    for (const hostile of ["../../artifacts/x.html", "a/b.png"]) {
      expect(() => publicKeyForPathname(`feedback/${WS}/${Date.now()}-${hostile}`)).toThrow("Not a public file pathname")
    }
    // Anything else is sanitized into a single safe file name.
    for (const hostile of ["..%2f..", "x\u0000.png", "..", ".", "a b\n.png"]) {
      const key = publicKeyForPathname(`feedback/${WS}/${Date.now()}-${hostile}`)
      expect(isPublicFileKey(key), key).toBe(true)
      expect(key.split("/")).toHaveLength(3)
    }
  })

  it("embed screenshots get a server capture name; anything else under that prefix is refused", () => {
    expect(publicKeyForPathname("embed-feedback/ws1/src1/capture.PNG")).toMatch(/^embed-feedback\/ws1\/src1\/capture-[0-9a-f-]{36}\.png$/)
    expect(() => publicKeyForPathname("embed-feedback/ws1/src1/evil.html")).toThrow("Not a public file pathname")
  })

  it("branding logos are keyed with a short sanitized name", () => {
    const key = publicKeyForPathname(`branding/${Date.now()}-${"x".repeat(300)}.png`)
    expect(isPublicFileKey(key)).toBe(true)
  })

  it.each(["artifacts/ws/a.html", "research/ws/a.pdf", "other/x", "feedback", "../feedback/a"])("refuses %s (not a public shape)", (pathname) => {
    expect(() => publicKeyForPathname(pathname)).toThrow()
  })
})

describe("s3PublicFileStore.put", () => {
  it("stores under public/, create-only, and returns the app route, not a bucket URL", async () => {
    s3.on(PutObjectCommand).resolves({})
    const { url } = await s3PublicFileStore.put(`feedback/${WS}/${Date.now()}-a.png`, new Uint8Array([1, 2]), { contentType: "image/png" })
    const [call] = s3.commandCalls(PutObjectCommand)
    const input = call!.args[0].input
    expect(url).toBe(`/api/files/public/${String(input.Key).slice("public/".length)}`)
    expect(url).not.toMatch(/amazonaws|compass-test-files|X-Amz/i)
    expect(input).toMatchObject({ Bucket: "compass-test-files", ContentType: "image/png", IfNoneMatch: "*", CacheControl: "no-store", ContentDisposition: "attachment" })
    expect(input).not.toHaveProperty("ACL")
    expect(String(input.Key).startsWith("public/feedback/")).toBe(true)
  })

  it("addRandomSuffix:false keeps an already-valid server-minted key exactly", async () => {
    s3.on(PutObjectCommand).resolves({})
    const key = `feedback/${WS}/${UUID}-${"a".repeat(64)}`
    const { url } = await s3PublicFileStore.put(key, new Uint8Array([1]), { contentType: "image/png", addRandomSuffix: false })
    expect(url).toBe(`/api/files/public/${key}`)
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input.Key).toBe(`public/${key}`)
  })

  it("addRandomSuffix:false refuses a pathname that is not a valid key, so a client pathname never becomes servable", async () => {
    for (const pathname of [`feedback/${WS}/${Date.now()}-a.png`, `feedback/${WS}/a.png`, "artifacts/ws/a.html", `feedback/${WS}/../x`]) {
      await expect(s3PublicFileStore.put(pathname, new Uint8Array([1]), { addRandomSuffix: false })).rejects.toThrow("Not a public file pathname")
    }
    expect(s3.calls()).toHaveLength(0)
  })

  it("takes the content type from a Blob/File when none is given", async () => {
    s3.on(PutObjectCommand).resolves({})
    await s3PublicFileStore.put(`branding/${Date.now()}-logo.png`, new Blob([new Uint8Array([1])], { type: "image/png" }))
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input.ContentType).toBe("image/png")
  })

  it("never replaces an existing object", async () => {
    s3.on(PutObjectCommand).rejects(Object.assign(new Error("exists"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } }))
    await expect(s3PublicFileStore.put(`feedback/${WS}/${UUID}-a.png`, new Uint8Array([1]), { addRandomSuffix: false })).rejects.toThrow("already exists")
  })
})

describe("s3PublicFileStore.fetch", () => {
  const key = `feedback/${WS}/${UUID}-a.png`

  it("reads the object behind an app-route URL", async () => {
    s3.on(GetObjectCommand).resolves({ Body: body(new Uint8Array([5, 6])), ContentType: "image/png" })
    expect(await s3PublicFileStore.fetch(`/api/files/public/${key}`)).toEqual({ bytes: new Uint8Array([5, 6]), contentType: "image/png" })
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input).toEqual({ Bucket: "compass-test-files", Key: `public/${key}` })
  })

  it("returns null for a missing object", async () => {
    s3.on(GetObjectCommand).rejects(Object.assign(new Error("gone"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }))
    expect(await s3PublicFileStore.fetch(`/api/files/public/${key}`)).toBeNull()
  })

  it("does not fetch anything that is not an exact app-route URL (no SSRF, no private prefix)", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch")
    for (const url of [
      `https://example.com/${key}`, `http://169.254.169.254/latest/meta-data`, `/api/files/public/${key}?x=1`,
      `/api/files/public/artifacts/${WS}/a.html`, `/api/files/public/../artifacts/a.html`, `https://abc.public.blob.vercel-storage.com/${key}`,
    ]) expect(await s3PublicFileStore.fetch(url)).toBeNull()
    expect(globalFetch).not.toHaveBeenCalled()
    expect(s3.calls()).toHaveLength(0)
    globalFetch.mockRestore()
  })

  it("access denied surfaces as an error, not as null", async () => {
    s3.on(GetObjectCommand).rejects(Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }))
    await expect(s3PublicFileStore.fetch(`/api/files/public/${key}`)).rejects.toMatchObject({ code: "access-denied" })
  })
})

describe("s3PublicFileStore.delete", () => {
  it("is not enabled: throws and contacts S3 never (including no tombstone write)", async () => {
    s3.on(DeleteObjectCommand).resolves({})
    s3.on(PutObjectCommand).resolves({})
    await expect(s3PublicFileStore.delete([`/api/files/public/feedback/${WS}/${UUID}-a.png`])).rejects.toMatchObject({ code: "deletion-disabled" })
    await expect(s3PublicFileStore.delete([])).rejects.toMatchObject({ code: "deletion-disabled" })
    expect(s3.calls()).toHaveLength(0)
  })
})
