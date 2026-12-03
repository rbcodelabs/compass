import { createHash, randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { getArtifactStorage, getResearchArtifactStorage } from "@/lib/artifact-storage"

const fake = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock("@/lib/db", () => ({ default: () => ({ $queryRawUnsafe: fake.query }) }))

const s3 = mockClient(S3Client)
const BUCKET = "compass-test-files"
const bytesBody = (bytes: Uint8Array) => ({ transformToByteArray: async () => bytes, transformToWebStream: () => new Response(bytes as BodyInit).body! }) as never
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

beforeEach(() => {
  s3.reset()
  fake.query.mockReset()
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", BUCKET)
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
})
afterEach(() => vi.unstubAllEnvs())

const mapping = (physical: string, digest = "x", provider = "s3", namespace = `${BUCKET}/artifacts/`) =>
  [{ provider_id: provider, namespace_id: namespace, physical_key: physical, expected_sha256: digest }]

describe("journal read paths resolve through the mapping on S3", () => {
  const ws = randomUUID()
  const logical = `docs/${ws}/images/plot.png`
  const physical = `workspace-import-assets/${ws}/${randomUUID()}/artifact/${"d".repeat(64)}`

  it("get reads the winning physical key, not the logical path", async () => {
    fake.query.mockResolvedValue(mapping(physical))
    s3.on(GetObjectCommand).resolves({ Body: bytesBody(new Uint8Array([4, 5])) })
    expect(await getArtifactStorage().get(logical)).toEqual(new Uint8Array([4, 5]))
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input.Key).toBe(`artifacts/${physical}`)
  })

  it("getStream (Docs images, downloads, re-export) resolves the same mapping", async () => {
    fake.query.mockResolvedValue(mapping(physical))
    s3.on(GetObjectCommand).resolves({ Body: bytesBody(new Uint8Array([4, 5, 6])), ContentLength: 3 })
    const storage = getArtifactStorage()
    const result = await storage.getStream!(logical)
    expect(result?.size).toBe(3)
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input.Key).toBe(`artifacts/${physical}`)
  })

  it("an unmapped path reads under its own key; no mapping lookup outside docs/artifacts/research roots", async () => {
    fake.query.mockResolvedValue([])
    s3.on(GetObjectCommand).resolves({ Body: bytesBody(new Uint8Array([1])) })
    await getArtifactStorage().get(`docs/${ws}/images/other.png`)
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input.Key).toBe(`artifacts/docs/${ws}/images/other.png`)
    await getArtifactStorage().get("agent-uploads/x.png")
    expect(fake.query).toHaveBeenCalledTimes(1)
  })

  it("research resolves under the research prefix with the research identity", async () => {
    const researchPhysical = `workspace-import-assets/${ws}/${randomUUID()}/research/${"e".repeat(64)}`
    fake.query.mockResolvedValue(mapping(researchPhysical, "x", "s3", `${BUCKET}/research/`))
    s3.on(GetObjectCommand).resolves({ Body: bytesBody(new Uint8Array([8])) })
    await getResearchArtifactStorage().get(`research/${ws}/att.pdf`)
    expect(s3.commandCalls(GetObjectCommand)[0]!.args[0].input.Key).toBe(`research/${researchPhysical}`)
  })

  it("a mapping recorded under another provider or bucket is refused, not read through the wrong store", async () => {
    for (const row of [mapping(physical, "x", "blob", "artstore1"), mapping(physical, "x", "s3", "other-bucket/artifacts/")]) {
      fake.query.mockResolvedValueOnce(row)
      await expect(getArtifactStorage().get(logical)).rejects.toThrow(/namespace is unavailable/)
      fake.query.mockResolvedValueOnce(row)
      await expect(getArtifactStorage().getStream!(logical)).rejects.toThrow(/namespace is unavailable/)
    }
    expect(s3.calls()).toHaveLength(0)
  })

  it("published import assets are create-only: overwrite is refused, a recreate lands at the winning key", async () => {
    const original = new Uint8Array([1, 2, 3])
    fake.query.mockResolvedValue(mapping(physical, sha(original)))
    const storage = getArtifactStorage()
    await expect(storage.put(logical, original, "image/png")).rejects.toThrow(/overwrite/i)
    s3.on(PutObjectCommand).resolves({})
    await expect(storage.put(logical, original, "image/png", { overwrite: false })).resolves.toEqual({ pathname: logical, created: true })
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({ Key: `artifacts/${physical}`, IfNoneMatch: "*" })
    // different bytes than the verified content never replace the asset
    s3.on(GetObjectCommand).resolves({ Body: bytesBody(original) })
    await expect(storage.put(logical, new Uint8Array([9]), "image/png", { overwrite: false })).resolves.toEqual({ pathname: logical, created: false })
  })

  it("deleting a mapped asset is refused and sends nothing", async () => {
    fake.query.mockResolvedValue(mapping(physical))
    await expect(getArtifactStorage().del(logical)).rejects.toMatchObject({ code: "deletion-disabled" })
    expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(0)
    expect(s3.calls()).toHaveLength(0)
  })
})

describe("default behavior of the mapped wrapper", () => {
  it("does not offer getStream when the underlying store has none (local and Blob unchanged)", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    vi.stubEnv("DATABASE_URL", "postgres://x")
    vi.stubEnv("VERCEL", "")
    expect(getArtifactStorage().getStream).toBeUndefined()
  })
})
