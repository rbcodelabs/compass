import { randomUUID } from "node:crypto"
import { Prisma, PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { AppPrismaClient } from "@/lib/db"
import { findReferencedFeedbackKeys } from "@/lib/feedback-attachment-ownership"
import { integrationDatabaseUrl } from "@/__tests__/helpers/integration-database"
import { replayAllMigrations } from "./helpers/replay-migrations"

/**
 * The reference scan against S3-form (relative app-route) attachment URLs on a real PostgreSQL: the real table, created by
 * replaying every registered migration, and the real ILIKE on the workspace UUID. Same shape as the Blob-form suite in
 * feedback-attachment-reference-scan.integration.test.ts.
 *
 * Set INTEGRATION_TEST_DATABASE_URL to the local compass_e2e database to enable.
 */
describe.skipIf(!integrationDatabaseUrl)("feedback attachment reference scan, S3-form URLs, on real PostgreSQL", () => {
  const prefix = `fa_scan_s3_${randomUUID().replaceAll("-", "").slice(0, 12)}`
  const schema = `${prefix}_dev`
  const admin = new Pool({ connectionString: integrationDatabaseUrl, max: 2 })
  const appPool = new Pool({ connectionString: integrationDatabaseUrl, max: 4 })
  let prisma: AppPrismaClient
  const previousDatabaseUrl = process.env.DATABASE_URL
  let owned = false

  const WS = randomUUID()
  const OTHER = randomUUID()
  const lead = (n: number) => `0f8fad5b-d9cb-469f-a165-7086772895${String(n).padStart(2, "0")}`
  const name = (n: number) => `${lead(n)}-f${n}.png`
  const route = (ws: string, n: number, suffix = "") => `/api/files/public/feedback/${ws}/${name(n)}${suffix}`
  const key = (n: number) => `feedback/${WS}/${name(n)}`

  async function insert(url: string) {
    await admin.query(`INSERT INTO "${schema}".feedback_attachment (feedback_item_id, url, filename, file_type, file_size) VALUES ($1, $2, 'f.png', 'image/png', 1)`, [randomUUID(), url])
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl
    vi.stubEnv("PGSCHEMA", prefix)
    vi.stubEnv("COMPASS_ENV", "development")
    vi.stubEnv("VERCEL_ENV", "")
    await admin.query(`CREATE SCHEMA "${prefix}"`)
    owned = true
    const replay = await replayAllMigrations(admin, prefix)
    expect(replay.status, JSON.stringify(await replay.json())).toBe(200)
    await admin.query(`ALTER SCHEMA "${prefix}" RENAME TO "${schema}"`)
    await insert(route(OTHER, 99)) // another workspace's own file: must not match the ILIKE
    await insert(route(WS, 1)) // plain
    await insert(route(WS, 2, "?download=1"))
    await insert(route(WS, 3, "#top"))
    await insert(`https://app.example.com${route(WS, 4)}`) // absolute form pointing at the same route
    await insert(`https://store123.public.blob.vercel-storage.com/feedback/${WS}/1700000000000-legacy.png`) // a Blob-era row next to the S3 rows
    prisma = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: new PrismaPg(appPool, { schema }) }) as unknown as AppPrismaClient
  }, 180_000)

  afterAll(async () => {
    await (prisma as unknown as PrismaClient | undefined)?.$disconnect()
    if (owned) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).then(() => admin.query(`DROP SCHEMA IF EXISTS "${prefix}" CASCADE`))
    await admin.end()
    await appPool.end()
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    vi.unstubAllEnvs()
  })

  it("reports exactly the S3-form, query, fragment and absolute rows' keys, plus the Blob row's key, and no other", async () => {
    const candidates = [1, 2, 3, 4, 5, 6].map(key)
    const referenced = await findReferencedFeedbackKeys(prisma, WS, [...candidates, `feedback/${WS}/1700000000000-legacy.png`])
    expect([...referenced].sort()).toEqual([key(1), key(2), key(3), key(4), `feedback/${WS}/1700000000000-legacy.png`].sort())
  })

  it("does not match another workspace's S3 rows, and is empty when no row mentions the workspace", async () => {
    expect([...(await findReferencedFeedbackKeys(prisma, randomUUID(), [key(1)]))]).toEqual([])
    expect([...(await findReferencedFeedbackKeys(prisma, OTHER, [`feedback/${OTHER}/${name(99)}`]))]).toEqual([`feedback/${OTHER}/${name(99)}`])
  })

  it("a stored value in an unrecognized relative form protects every candidate (fail closed)", async () => {
    await insert(`/not-the-route/feedback/${WS}/${name(7)}`)
    const candidates = [1, 5, 6, 7].map(key)
    expect([...(await findReferencedFeedbackKeys(prisma, WS, candidates))].sort()).toEqual([...candidates].sort())
  })
})
