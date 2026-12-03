import { randomUUID } from "node:crypto"
import { Pool } from "pg"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { integrationDatabaseUrl } from "./helpers/integration-database"

vi.mock("@/lib/schema", () => ({ getActiveSchema: () => "pg_temp" }))

const s3 = mockClient(S3Client)

beforeEach(() => {
  s3.reset()
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
  vi.stubEnv("VERCEL", "1")
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fixture_test")
  vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_artifacts_test")
})
afterEach(() => vi.unstubAllEnvs())

/** The same temp tables the other journal integration suites use, on a real Postgres. */
async function withJournal<T>(run: (ctx: { db: import("pg").PoolClient; tx: { $queryRawUnsafe<R>(sql: string, ...args: unknown[]): Promise<R> } }) => Promise<T>) {
  const pool = new Pool({ connectionString: integrationDatabaseUrl })
  const db = await pool.connect()
  try {
    await db.query(`CREATE TEMP TABLE workspace_import_operations (
      workspace_id uuid PRIMARY KEY, attempt_id uuid, epoch integer, phase text, lease_expires_at timestamptz, updated_at timestamptz)`)
    await db.query(`CREATE TEMP TABLE workspace_import_assets (
      attempt_id uuid, workspace_id uuid, logical_key text, physical_key text, backend text, state text, provider_id text, namespace_id text,
      expected_bytes bigint, expected_sha256 text, updated_at timestamptz DEFAULT now(), PRIMARY KEY(attempt_id,logical_key))`)
    await db.query("CREATE TEMP TABLE workspace_import_required_assets (attempt_id uuid, logical_key text, PRIMARY KEY(attempt_id,logical_key))")
    const tx = { async $queryRawUnsafe<R>(sql: string, ...args: unknown[]) { return (await db.query(sql, args)).rows as R } }
    return await run({ db, tx })
  } finally {
    db.release()
    await pool.end()
  }
}

async function startOwner(db: import("pg").PoolClient, leaseSeconds = 60) {
  const owner = { attemptId: randomUUID(), workspaceId: randomUUID(), epoch: 1 }
  await db.query("INSERT INTO workspace_import_operations VALUES ($1,$2,1,'applying', clock_timestamp() + ($3 || ' seconds')::interval, now())", [owner.workspaceId, owner.attemptId, String(leaseSeconds)])
  return owner
}

const sha = "b".repeat(64)

it.skipIf(!integrationDatabaseUrl)("records the S3 identity, accepts the committed attempt only under the same bucket, and refuses any other provider", async () => {
  await withJournal(async ({ db, tx }) => {
    const { reserveImportAsset, verifyImportAsset, lookupImportAssetMapping } = await import("@/lib/workspace-export/asset-journal")
    const { importProviderIdentity } = await import("@/lib/workspace-export/provider-identity")
    const { privateProviderIdentity } = await import("@/lib/artifact-storage")
    const { isPublicFileKey } = await import("@/lib/public-file-keys")
    const owner = await startOwner(db)
    const logical = `docs/${owner.workspaceId}/images/chart.png`

    const physical = await reserveImportAsset(tx, owner, "artifact", logical, { ...importProviderIdentity("artifact"), bytes: 10, sha256: sha })
    expect((await db.query("SELECT provider_id, namespace_id, state FROM workspace_import_assets")).rows[0]).toEqual({
      provider_id: "s3", namespace_id: "compass-test-files/artifacts/", state: "reserved",
    })
    const feedback = await reserveImportAsset(tx, owner, "feedback", "attachment-1", { ...importProviderIdentity("feedback"), bytes: 4, sha256: sha })
    expect(feedback).toBe(`feedback/${owner.workspaceId}/${owner.attemptId}-${feedback.split("-").pop()}`)
    expect(isPublicFileKey(feedback)).toBe(true) // an S3 public store can hold the journal's physical key as is
    expect((await db.query("SELECT provider_id, namespace_id FROM workspace_import_assets WHERE backend='feedback'")).rows[0])
      .toEqual({ provider_id: "s3", namespace_id: "compass-test-files/public/" })

    await verifyImportAsset(tx, owner, "artifact", logical, physical)
    await db.query("UPDATE workspace_import_operations SET phase='committed'")
    const lookup = () => lookupImportAssetMapping(tx, owner.workspaceId, "artifact", logical, () => privateProviderIdentity("artifact"))
    expect(await lookup()).toEqual({ path: physical, digest: sha })

    vi.stubEnv("COMPASS_S3_BUCKET", "another-bucket")
    await expect(lookup()).rejects.toThrow(/namespace is unavailable/)
    vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    await expect(lookup()).rejects.toThrow(/namespace is unavailable/) // Blob is active now; an S3 row is never read through it
  })
})

it.skipIf(!integrationDatabaseUrl)("stale owner: a fenced or expired attempt cannot reserve, so no S3 write is ever issued for it", async () => {
  await withJournal(async ({ db, tx }) => {
    const { reserveImportAsset } = await import("@/lib/workspace-export/asset-journal")
    const { importProviderIdentity } = await import("@/lib/workspace-export/provider-identity")
    const owner = await startOwner(db)
    const identity = { ...importProviderIdentity("feedback"), bytes: 1, sha256: sha }

    await db.query("UPDATE workspace_import_operations SET epoch=2") // another claimant took over
    await expect(reserveImportAsset(tx, owner, "feedback", "a", identity)).rejects.toThrow(/ownership changed/i)
    await db.query("UPDATE workspace_import_operations SET epoch=1, lease_expires_at=clock_timestamp()-interval '1 second'") // lease lapsed
    await expect(reserveImportAsset(tx, owner, "feedback", "a", identity)).rejects.toThrow(/ownership changed/i)
    expect((await db.query("SELECT count(*)::int AS n FROM workspace_import_assets")).rows[0].n).toBe(0)
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0)
  })
})

it.skipIf(!integrationDatabaseUrl)("lost response and failed cleanup: the reservation stays journaled and no S3 object is deleted", async () => {
  await withJournal(async ({ db, tx }) => {
    const { reserveImportAsset, verifyImportAsset } = await import("@/lib/workspace-export/asset-journal")
    const { sweepAbandonedAssets } = await import("@/lib/workspace-export/abandoned-assets")
    const { importProviderIdentity } = await import("@/lib/workspace-export/provider-identity")
    const { s3PublicFileStore } = await import("@/lib/storage/s3-public-store")
    const { createS3Storage } = await import("@/lib/storage/s3")
    const owner = await startOwner(db)

    // reserve (committed) -> write whose response is lost -> nothing is verified
    const physical = await reserveImportAsset(tx, owner, "feedback", "a", { ...importProviderIdentity("feedback"), bytes: 1, sha256: sha })
    s3.on(PutObjectCommand).rejects(Object.assign(new Error("socket hang up"), { name: "TimeoutError" }))
    await expect(s3PublicFileStore.put(physical, new Uint8Array([1]), { contentType: "image/png", addRandomSuffix: false })).rejects.toThrow(/S3 put failed/)
    expect((await db.query("SELECT state FROM workspace_import_assets")).rows[0].state).toBe("reserved")

    // the attempt is abandoned; the sweep tries to retire both a reserved and a verified asset, and the provider refuses
    const priv = await reserveImportAsset(tx, owner, "artifact", `docs/${owner.workspaceId}/images/x.png`, { ...importProviderIdentity("artifact"), bytes: 1, sha256: sha })
    await verifyImportAsset(tx, owner, "artifact", `docs/${owner.workspaceId}/images/x.png`, priv)
    await db.query("UPDATE workspace_import_operations SET phase='rolled_back'")
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const adapters = {
      feedback: { ...importProviderIdentity("feedback"), remove: (key: string) => s3PublicFileStore.delete([`/api/files/public/${key}`]) },
      artifact: { ...importProviderIdentity("artifact"), remove: (key: string) => createS3Storage("artifacts").del(key) },
    }
    const result = await sweepAbandonedAssets(tx, (store) => adapters[store as "feedback" | "artifact"])
    expect(result).toEqual({ considered: 2, cleaned: 0 })
    expect((await db.query("SELECT backend, state FROM workspace_import_assets ORDER BY backend")).rows)
      .toEqual([{ backend: "artifact", state: "verified" }, { backend: "feedback", state: "reserved" }])
    expect(errors).toHaveBeenCalledTimes(2) // reported, not swallowed
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/compass-test-files|workspace-import-assets|feedback\//)
    errors.mockRestore()
    expect(s3.calls().filter((call) => call.args[0].constructor.name !== "PutObjectCommand")).toHaveLength(0)
  })
})
