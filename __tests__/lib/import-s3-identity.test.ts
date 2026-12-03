import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { readFileSync } from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { privateProviderIdentity } from "@/lib/artifact-storage"
import { importProviderIdentity } from "@/lib/workspace-export/provider-identity"
import { copyPublicImportAsset, expectedPublicImportUrl } from "@/lib/workspace-export/public-import-asset"
import { isPublicFileKey } from "@/lib/public-file-keys"
import { s3PublicFileStore } from "@/lib/storage/s3-public-store"
import { getPublicFileStore, vercelBlobPublicFileStore } from "@/lib/storage/public-store"

const s3 = mockClient(S3Client)
const sweep = vi.hoisted(() => ({ fn: vi.fn<(db: unknown, adapterFor: unknown) => Promise<{ considered: number; cleaned: number }>>(async () => ({ considered: 0, cleaned: 0 })) }))
const BLOB_TOKEN = "vercel_blob_rw_fixture_test"
const BLOB_HOST = "fixture.public.blob.vercel-storage.com"
const WS = randomUUID()
const ATTEMPT = randomUUID()
const PHYSICAL = `feedback/${WS}/${ATTEMPT}-${"a".repeat(64)}`
const bytesBody = (bytes: Uint8Array) => ({ transformToByteArray: async () => bytes, transformToWebStream: () => new Response(bytes as BodyInit).body! }) as never

function useS3() {
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
}

beforeEach(() => {
  s3.reset()
  vi.stubEnv("VERCEL", "1")
  vi.stubEnv("DATABASE_URL", "")
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", BLOB_TOKEN)
  vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_artifacts_test")
  vi.stubEnv("RESEARCH_BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_research_test")
})
afterEach(() => vi.unstubAllEnvs())

describe("importProviderIdentity", () => {
  it("is unchanged by default: Blob store host for feedback, token store ids for private stores", () => {
    expect(importProviderIdentity("feedback")).toEqual({ provider: "blob", namespace: BLOB_HOST })
    expect(importProviderIdentity("artifact")).toEqual({ provider: "blob", namespace: "artifacts" })
    expect(importProviderIdentity("research")).toEqual({ provider: "blob", namespace: "research" })
  })

  it("ignores S3 settings unless the backend is s3", () => {
    vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
    expect(importProviderIdentity("feedback")).toEqual({ provider: "blob", namespace: BLOB_HOST })
    expect(privateProviderIdentity("artifact")).toEqual({ provider: "blob", namespace: "artifacts" })
    expect(getPublicFileStore()).toBe(vercelBlobPublicFileStore)
  })

  it("names the s3 bucket and prefix for every store when selected, ahead of any Blob or local rule", () => {
    useS3()
    vi.stubEnv("VERCEL", "")
    vi.stubEnv("DATABASE_URL", "postgres://x") // would be local disk by default
    expect(importProviderIdentity("artifact")).toEqual({ provider: "s3", namespace: "compass-test-files/artifacts/" })
    expect(importProviderIdentity("research")).toEqual({ provider: "s3", namespace: "compass-test-files/research/" })
    expect(importProviderIdentity("feedback")).toEqual({ provider: "s3", namespace: "compass-test-files/public/" })
    expect(privateProviderIdentity("artifact")).toEqual(importProviderIdentity("artifact"))
    expect(getPublicFileStore()).toBe(s3PublicFileStore)
  })

  it("throws for an unknown backend value instead of falling back", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "gcs")
    expect(() => importProviderIdentity("artifact")).toThrow(/must be "s3"/)
    expect(() => importProviderIdentity("feedback")).toThrow(/must be "s3"/)
  })
})

describe("expectedPublicImportUrl: provider-neutral location check", () => {
  it("Blob: the exact https host and key, as before", () => {
    expect(expectedPublicImportUrl({ provider: "blob", namespace: BLOB_HOST }, PHYSICAL)).toBe(`https://${BLOB_HOST}/${PHYSICAL}`)
  })

  it("S3: the app-relative route for the key, never a bucket host", () => {
    expect(expectedPublicImportUrl({ provider: "s3", namespace: "compass-test-files/public/" }, PHYSICAL)).toBe(`/api/files/public/${PHYSICAL}`)
  })

  it("S3: a reserved key that is not a valid public key is refused", () => {
    expect(() => expectedPublicImportUrl({ provider: "s3", namespace: "compass-test-files/public/" }, `workspace-import-assets/${WS}/x`)).toThrow("Not a public file key")
  })

  it("the journal's attempt-qualified feedback key is a valid public key", () => {
    expect(isPublicFileKey(PHYSICAL)).toBe(true)
  })
})

describe("public import asset copied to S3 (fake S3 only)", () => {
  const data = new Uint8Array([1, 2, 3, 4])
  const identity = () => importProviderIdentity("feedback")
  const adapters = () => ({
    putPublic: async (pathname: string, bytes: Uint8Array, contentType: string) =>
      (await s3PublicFileStore.put(pathname, bytes, { contentType, addRandomSuffix: false })).url,
    fetchPublic: (url: string) => s3PublicFileStore.fetch(url),
  })
  const journal = () => ({ reserve: vi.fn(async () => PHYSICAL), verify: vi.fn(async () => undefined) })

  beforeEach(useS3)

  it("reserves first, writes create-only at the exact reserved key, reads it back, then verifies", async () => {
    const order: string[] = []
    const j = { reserve: vi.fn(async () => { order.push("reserve"); return PHYSICAL }), verify: vi.fn(async () => { order.push("verify") }) }
    s3.on(PutObjectCommand).callsFake(() => { order.push("put"); return {} })
    s3.on(GetObjectCommand).callsFake(() => { order.push("read"); return { Body: bytesBody(data), ContentType: "image/png" } })
    const url = await copyPublicImportAsset(adapters(), j, "attachment-1", data, "image/png", identity())
    expect(url).toBe(`/api/files/public/${PHYSICAL}`)
    expect(order).toEqual(["reserve", "put", "read", "verify"])
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({ Key: `public/${PHYSICAL}`, IfNoneMatch: "*" })
    expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(0)
  })

  it("lost response: the write may have landed, but nothing is verified and nothing is deleted", async () => {
    const j = journal()
    s3.on(PutObjectCommand).rejects(Object.assign(new Error("socket hang up"), { name: "TimeoutError" }))
    await expect(copyPublicImportAsset(adapters(), j, "a", data, "image/png", identity())).rejects.toThrow(/S3 put failed/)
    expect(j.reserve).toHaveBeenCalledTimes(1)
    expect(j.verify).not.toHaveBeenCalled()
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(0)
  })

  it("ambiguous write: the key already exists (412), so it is not settled and nothing is replaced or deleted", async () => {
    const j = journal()
    s3.on(PutObjectCommand).rejects(Object.assign(new Error("exists"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } }))
    await expect(copyPublicImportAsset(adapters(), j, "a", data, "image/png", identity())).rejects.toThrow("Public file already exists")
    expect(j.verify).not.toHaveBeenCalled()
    expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(0)
  })

  it("a missing object alone never settles a write (readback returns nothing)", async () => {
    const j = journal()
    s3.on(PutObjectCommand).resolves({})
    s3.on(GetObjectCommand).rejects(Object.assign(new Error("gone"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }))
    await expect(copyPublicImportAsset(adapters(), j, "a", data, "image/png", identity())).rejects.toThrow(/verification failed/i)
    expect(j.verify).not.toHaveBeenCalled()
  })

  it("different bytes at the key fail verification", async () => {
    const j = journal()
    s3.on(PutObjectCommand).resolves({})
    s3.on(GetObjectCommand).resolves({ Body: bytesBody(new Uint8Array([9])), ContentType: "image/png" })
    await expect(copyPublicImportAsset(adapters(), j, "a", data, "image/png", identity())).rejects.toThrow(/verification failed/i)
    expect(j.verify).not.toHaveBeenCalled()
  })

  it("stale owner: a lease lost during the write stops before readback and verify", async () => {
    const j = journal()
    s3.on(PutObjectCommand).resolves({})
    const loseLease = async <T,>(io: () => Promise<T>): Promise<T> => { await io(); throw new Error("lease lost") }
    await expect(copyPublicImportAsset(adapters(), j, "a", data, "image/png", identity(), loseLease)).rejects.toThrow("lease lost")
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(j.verify).not.toHaveBeenCalled()
  })

  it("a store that answers at a different location than reserved is rejected", async () => {
    const j = journal()
    const wrong = { putPublic: async () => `/api/files/public/feedback/${WS}/${randomUUID()}-${"b".repeat(64)}`, fetchPublic: async () => ({ bytes: data, contentType: "image/png" }) }
    await expect(copyPublicImportAsset(wrong, j, "a", data, "image/png", identity())).rejects.toThrow(/location differs/i)
    expect(j.verify).not.toHaveBeenCalled()
  })
})

describe("cleanup on S3 (no deletion in this phase)", () => {
  it("the cron adapters carry the import identity, and removing an S3 asset fails visibly without sending a delete", async () => {
    vi.resetModules()
    vi.doMock("@/lib/db", () => ({ default: () => ({}) }))
    vi.doMock("@/lib/workspace-export/abandoned-assets", () => ({ sweepAbandonedAssets: sweep.fn }))
    vi.stubEnv("CRON_SECRET", "fixture-secret")
    useS3()
    const { GET } = await import("@/app/api/cron/import-asset-cleanup/route")
    const response = await GET(new Request("https://fixture.invalid/api/cron/import-asset-cleanup", { headers: { authorization: "Bearer fixture-secret" } }))
    expect(response.status).toBe(200)
    const adapterFor = sweep.fn.mock.calls[0]![1] as (store: "artifact" | "research" | "feedback") => { provider: string; namespace: string; remove(key: string): Promise<void> }
    s3.on(DeleteObjectCommand).resolves({})
    s3.on(PutObjectCommand).resolves({})
    for (const store of ["artifact", "research", "feedback"] as const) {
      const adapter = adapterFor(store)
      expect({ provider: adapter.provider, namespace: adapter.namespace }).toEqual(importProviderIdentity(store))
      expect(adapter.provider).toBe("s3")
      const key = store === "feedback" ? PHYSICAL : `workspace-import-assets/${WS}/${ATTEMPT}/${store}/${"c".repeat(64)}`
      await expect(adapter.remove(key)).rejects.toMatchObject({ code: "deletion-disabled" })
    }
    expect(s3.calls()).toHaveLength(0)
    vi.doUnmock("@/lib/db")
    vi.doUnmock("@/lib/workspace-export/abandoned-assets")
  })

  it("the import route and the cleanup cron take their identity from the same function", () => {
    const root = path.resolve(__dirname, "../..")
    for (const file of ["app/api/workspace-import/[orgSlug]/route.ts", "app/api/cron/import-asset-cleanup/route.ts", "lib/workspace-export/import.ts"]) {
      const source = readFileSync(path.join(root, file), "utf8")
      expect(source, file).toContain("importProviderIdentity")
      expect(source, file).not.toMatch(/privateProviderIdentity|provider: "blob"/)
    }
  })
})
