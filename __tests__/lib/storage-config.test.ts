import { describe, expect, it } from "vitest"
import { resolveStorageBackend, s3BackendSelected, s3Config } from "@/lib/storage/config"

describe("resolveStorageBackend", () => {
  it.each([
    [{}, "default"],
    [{ COMPASS_STORAGE_BACKEND: "" }, "default"],
    [{ COMPASS_STORAGE_BACKEND: "  " }, "default"],
    [{ COMPASS_STORAGE_BACKEND: "blob" }, "default"],
    [{ COMPASS_STORAGE_BACKEND: "S3" }, "s3"],
    [{ COMPASS_STORAGE_BACKEND: " s3 " }, "s3"],
    // An S3 bucket on its own never selects S3.
    [{ COMPASS_S3_BUCKET: "compass-files" }, "default"],
    [{ COMPASS_S3_BUCKET: "compass-files", COMPASS_S3_REGION: "us-east-1", AWS_ROLE_ARN: "arn:aws:iam::1:role/x" }, "default"],
    [{ DATABASE_URL: "postgres://x", VERCEL: "1" }, "default"],
  ] as const)("%j -> %s", (env, expected) => {
    expect(resolveStorageBackend(env)).toBe(expected)
  })

  it.each(["local", "gcs", "true", "1"])("throws for %s instead of falling back", (value) => {
    expect(() => resolveStorageBackend({ COMPASS_STORAGE_BACKEND: value })).toThrow(/must be "s3"/)
    expect(s3BackendSelected({ COMPASS_STORAGE_BACKEND: value })).toBe(false)
  })

  it("s3BackendSelected is true only for s3", () => {
    expect(s3BackendSelected({ COMPASS_STORAGE_BACKEND: "s3" })).toBe(true)
    expect(s3BackendSelected({ COMPASS_S3_BUCKET: "compass-files" })).toBe(false)
    expect(s3BackendSelected({})).toBe(false)
  })
})

describe("s3Config", () => {
  const on = { COMPASS_STORAGE_BACKEND: "s3" }

  it("refuses to run unless the backend is s3, even with a bucket", () => {
    expect(() => s3Config({ COMPASS_S3_BUCKET: "compass-files" })).toThrow("COMPASS_STORAGE_BACKEND=s3")
  })

  it("requires a valid bucket", () => {
    expect(() => s3Config(on)).toThrow("requires COMPASS_S3_BUCKET")
    expect(() => s3Config({ ...on, COMPASS_S3_BUCKET: "Bad_Bucket" })).toThrow("not a valid S3 bucket name")
  })

  it("reads bucket, region and path style; the region falls through to AWS_REGION", () => {
    expect(s3Config({ ...on, COMPASS_S3_BUCKET: "compass-files" })).toEqual({ bucket: "compass-files", region: undefined, forcePathStyle: false })
    expect(s3Config({ ...on, COMPASS_S3_BUCKET: "compass-files", AWS_REGION: "eu-west-1" }).region).toBe("eu-west-1")
    expect(s3Config({ ...on, COMPASS_S3_BUCKET: "compass-files", AWS_REGION: "eu-west-1", COMPASS_S3_REGION: "us-east-2", COMPASS_S3_FORCE_PATH_STYLE: "1" }))
      .toEqual({ bucket: "compass-files", region: "us-east-2", forcePathStyle: true })
  })

  it("never reads credentials", () => {
    const config = s3Config({ ...on, COMPASS_S3_BUCKET: "compass-files", AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" })
    expect(JSON.stringify(config)).not.toMatch(/AKIA|secret/)
  })
})
