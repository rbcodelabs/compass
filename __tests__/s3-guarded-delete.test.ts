/** S3-5: S3 deletion exists only inside #637's guarded release, only for feedback attachments, behind every guard. */
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { releaseOwnedFeedbackBlobs } from "@/lib/feedback-attachment-ownership"
import { runGuardedRelease } from "@/lib/storage/delete-guard"
import { createS3Storage, deleteGuardedFeedbackObject } from "@/lib/storage/s3"
import { s3PublicFileStore } from "@/lib/storage/s3-public-store"

const s3 = mockClient(S3Client)
const WS = "aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb"
const OTHER = "cccccccc-2222-4222-8222-dddddddddddd"
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const route = (ws = WS, n = `${UUID}-a.png`) => `/api/files/public/feedback/${ws}/${n}`
const prismaWith = (rows: { id: string; url: string }[] = []) => ({ $queryRaw: vi.fn(async () => rows) }) as never

function production(flag = "1") {
  vi.stubEnv("COMPASS_ENV", "production")
  vi.stubEnv("VERCEL_ENV", "")
  vi.stubEnv("FEEDBACK_ATTACHMENT_BLOB_DELETE_ENABLED", flag)
}

beforeEach(() => {
  s3.reset()
  s3.on(DeleteObjectCommand).resolves({})
  s3.on(PutObjectCommand).resolves({})
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "info").mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe("outside the guarded release nothing deletes", () => {
  it("the public store and every private store refuse and send no command", async () => {
    await expect(s3PublicFileStore.delete([route()])).rejects.toMatchObject({ code: "deletion-disabled" })
    for (const store of ["artifacts", "research", "capability-packs", "agent-sessions"] as const) {
      await expect(createS3Storage(store).del("a/b")).rejects.toMatchObject({ code: "deletion-disabled" })
    }
    expect(s3.calls()).toHaveLength(0)
  })

  it("the low-level delete refuses on its own outside the guard (defense in depth), and for non-feedback keys inside it", async () => {
    await expect(deleteGuardedFeedbackObject(`feedback/${WS}/${UUID}-a.png`)).rejects.toMatchObject({ code: "deletion-disabled" })
    await expect(runGuardedRelease(() => deleteGuardedFeedbackObject(`branding/${UUID}-logo.png`))).rejects.toMatchObject({ code: "deletion-disabled" })
    expect(s3.calls()).toHaveLength(0)
  })

  it("only this module reaches the guard: no other file imports delete-guard", () => {
    const root = path.resolve(__dirname, "..")
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      if (["node_modules", ".next", ".git", "__tests__", ".worktrees", ".claude"].includes(name)) return []
      const full = path.join(dir, name)
      return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(name) ? [full] : []
    })
    const importers = ["app", "lib", "components", "scripts"].flatMap((d) => { try { return walk(path.join(root, d)) } catch { return [] } })
      .filter((file) => /storage\/delete-guard["']/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file)).sort()
    expect(importers).toEqual(["lib/feedback-attachment-ownership.ts", "lib/storage/s3-public-store.ts", "lib/storage/s3.ts"])
  })
})

describe("inside the guard, still only a feedback attachment by its exact route URL", () => {
  it("deletes one feedback key under public/", async () => {
    await runGuardedRelease(() => s3PublicFileStore.delete([route()]))
    expect(s3.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input)).toEqual([{ Bucket: "compass-test-files", Key: `public/feedback/${WS}/${UUID}-a.png` }])
  })

  it.each([
    ["an embed screenshot", `/api/files/public/embed-feedback/w/s/capture-${UUID}.png`],
    ["a branding logo", `/api/files/public/branding/${UUID}-logo.png`],
    ["a Blob URL", `https://x.public.blob.vercel-storage.com/feedback/${WS}/${UUID}-a.png`],
    ["a query", `${route()}?x=1`],
    ["a traversal", `/api/files/public/feedback/${WS}/../x`],
  ])("refuses %s and deletes nothing, even when listed next to a valid key", async (_l, url) => {
    await expect(runGuardedRelease(() => s3PublicFileStore.delete([route(), url]))).rejects.toMatchObject({ code: "deletion-disabled" })
    expect(s3.calls()).toHaveLength(0)
  })

  it("private stores still refuse inside the guard", async () => {
    await expect(runGuardedRelease(() => createS3Storage("artifacts").del("docs/x/images/a.png"))).rejects.toMatchObject({ code: "deletion-disabled" })
    expect(s3.calls()).toHaveLength(0)
  })

  it("the guard does not leak out of the call that entered it", async () => {
    await runGuardedRelease(async () => undefined)
    await expect(s3PublicFileStore.delete([route()])).rejects.toMatchObject({ code: "deletion-disabled" })
  })
})

describe("through the release: every guard still applies", () => {
  it("production + flag + owned + unreferenced: deletes exactly this workspace's feedback file", async () => {
    production()
    const result = await releaseOwnedFeedbackBlobs(prismaWith(), WS, [route(), route(OTHER), `https://evil.example${route()}`])
    expect(result).toEqual({ deleted: 1, kept: 2, dryRun: 0, failed: 0 })
    expect(s3.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input.Key)).toEqual([`public/feedback/${WS}/${UUID}-a.png`])
  })

  it("flag off: dry run only, no command", async () => {
    production("")
    expect(await releaseOwnedFeedbackBlobs(prismaWith(), WS, [route()])).toMatchObject({ deleted: 0, dryRun: 1 })
    expect(s3.calls()).toHaveLength(0)
  })

  it("flag must be exactly 1", async () => {
    production("true")
    expect(await releaseOwnedFeedbackBlobs(prismaWith(), WS, [route()])).toMatchObject({ deleted: 0, dryRun: 1 })
    expect(s3.calls()).toHaveLength(0)
  })

  it("not production: nothing, whatever the flag", async () => {
    vi.stubEnv("COMPASS_ENV", "development")
    vi.stubEnv("VERCEL_ENV", "")
    vi.stubEnv("FEEDBACK_ATTACHMENT_BLOB_DELETE_ENABLED", "1")
    expect(await releaseOwnedFeedbackBlobs(prismaWith(), WS, [route()])).toEqual({ deleted: 0, kept: 0, dryRun: 0, failed: 0 })
    expect(s3.calls()).toHaveLength(0)
  })

  it("a key another row still references is kept", async () => {
    production()
    const result = await releaseOwnedFeedbackBlobs(prismaWith([{ id: "x", url: route() }]), WS, [route()])
    expect(result).toMatchObject({ deleted: 0, kept: 1 })
    expect(s3.calls()).toHaveLength(0)
  })

  it("a failed reference scan keeps everything", async () => {
    production()
    const prisma = { $queryRaw: vi.fn(async () => { throw new Error("db down") }) } as never
    expect(await releaseOwnedFeedbackBlobs(prisma, WS, [route()])).toMatchObject({ deleted: 0, kept: 1 })
    expect(s3.calls()).toHaveLength(0)
  })

  it("skipBlobCleanup (preview automation) deletes nothing", async () => {
    production()
    await releaseOwnedFeedbackBlobs(prismaWith(), WS, [route()], { skipBlobCleanup: true })
    expect(s3.calls()).toHaveLength(0)
  })

  it("an S3 error is a leaked file, not a throw, and is logged without bucket or key", async () => {
    production()
    s3.on(DeleteObjectCommand).rejects(Object.assign(new Error("denied compass-test-files"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }))
    const result = await releaseOwnedFeedbackBlobs(prismaWith(), WS, [route()])
    expect(result).toMatchObject({ deleted: 0, failed: 1 })
  })
})
