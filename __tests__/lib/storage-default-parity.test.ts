import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getArtifactStorage, shouldUseLocalStorage } from "@/lib/artifact-storage"
import { getPublicFileStore } from "@/lib/storage/public-store"
import { vercelBlobPublicFileStore } from "@/lib/storage/public-store"
import { resolveStorageBackend } from "@/lib/storage/config"

/**
 * With COMPASS_STORAGE_BACKEND unset (or "blob"), storage behaves exactly as it did before the S3 modules existed, whatever
 * other COMPASS_S3_* / AWS_* variables are present.
 */
afterEach(() => vi.unstubAllEnvs())

const S3_NOISE = {
  COMPASS_S3_BUCKET: "compass-files",
  COMPASS_S3_REGION: "us-east-1",
  COMPASS_S3_FORCE_PATH_STYLE: "1",
  AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/x",
  AWS_REGION: "us-east-1",
} as const

describe("unset backend keeps today's behavior", () => {
  it.each([
    ["Vercel + DATABASE_URL", { VERCEL: "1", DATABASE_URL: "postgres://x" }, false],
    ["Vercel, no DATABASE_URL", { VERCEL: "1", DATABASE_URL: "" }, false],
    ["off Vercel + DATABASE_URL", { VERCEL: "", DATABASE_URL: "postgres://x" }, true],
    ["off Vercel, no DATABASE_URL", { VERCEL: "", DATABASE_URL: "" }, false],
  ] as const)("%s: local-disk rule is unchanged", (_name, env, local) => {
    for (const [name, value] of Object.entries({ ...env, ...S3_NOISE })) vi.stubEnv(name, value)
    for (const backend of [undefined, "", "blob"]) {
      vi.stubEnv("COMPASS_STORAGE_BACKEND", backend ?? "")
      expect(resolveStorageBackend()).toBe("default")
      expect(shouldUseLocalStorage()).toBe(local)
    }
  })

  it("the public store is still the Vercel Blob store, with S3 variables set", () => {
    for (const [name, value] of Object.entries(S3_NOISE)) vi.stubEnv(name, value)
    expect(getPublicFileStore()).toBe(vercelBlobPublicFileStore)
  })

  it("private storage still demands its Blob token, with S3 variables set", async () => {
    for (const [name, value] of Object.entries(S3_NOISE)) vi.stubEnv(name, value)
    vi.stubEnv("VERCEL", "1")
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "")
    await expect(getArtifactStorage().get("a/b.html")).rejects.toThrow("Private artifact storage is not configured")
  })
})

describe("storage SDK containment", () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      if (["node_modules", ".next", ".git", "__tests__", ".worktrees", ".claude"].includes(name)) return []
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) return sourceFiles(full)
      return /\.(ts|tsx)$/.test(name) ? [full] : []
    })
  }

  it("no module outside lib/storage imports @aws-sdk/client-s3", () => {
    const root = path.resolve(__dirname, "../..")
    const offenders = ["app", "components", "lib", "scripts", "packages"]
      .flatMap((dir) => { try { return sourceFiles(path.join(root, dir)) } catch { return [] } })
      .filter((file) => !file.includes(`${path.sep}lib${path.sep}storage${path.sep}`))
      .filter((file) => /from\s+["']@aws-sdk\/client-s3["']/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file))
    expect(offenders).toEqual([])
  })
})
