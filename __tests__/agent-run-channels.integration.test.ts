import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { Prisma, PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { integrationDatabaseUrl } from "@/__tests__/helpers/integration-database"
import { createPrismaRunChannelStore } from "@/lib/agent-run-channel-store"
import { AGENT_RUN_CHANNELS_MIGRATION } from "@/lib/migrations/agent-run-channels"
import { applyMigrations } from "@/lib/migrations/runner"
import type { AppPrismaClient } from "@/lib/db"
import { injectUpdatedAtExtension } from "@/lib/prisma-updated-at"

const config = vi.hoisted(() => ({ schema: "" }))
vi.mock("@/lib/schema", async (original) => ({ ...(await original<object>()), getActiveSchema: () => config.schema }))

const databaseUrl = integrationDatabaseUrl

/** Migration 132 applied through the real runner, and the lease store against the real table (claim races, renew, release, adoption). */
describe.skipIf(!databaseUrl)("run channel lease on PostgreSQL", () => {
  const schema = `run_channel_${randomUUID().replaceAll("-", "")}`
  const pool = new Pool({ connectionString: databaseUrl, max: 6 })
  let prisma: AppPrismaClient
  let owned = false
  const t0 = new Date("2026-11-20T12:00:00Z")
  let clock = t0
  const store = () => createPrismaRunChannelStore(prisma, () => clock)

  beforeAll(async () => {
    const url = new URL(databaseUrl!)
    await pool.query(`CREATE SCHEMA "${schema}"`)
    owned = true
    url.searchParams.set("schema", schema)
    execFileSync("pnpm", ["exec", "prisma", "db", "push", "--url", url.toString()], { stdio: "pipe", timeout: 180_000 })
    // Rebuild the table through the migration itself, so its SQL and postcondition run against a real catalog.
    await pool.query(`DROP TABLE "${schema}".agent_run_channels`)
    const previous = process.env.DATABASE_URL
    process.env.DATABASE_URL = databaseUrl
    try {
      const result = await applyMigrations(pool, schema, AGENT_RUN_CHANNELS_MIGRATION)
      expect(result.status, await result.text()).toBe(200)
      const replay = await applyMigrations(pool, schema, AGENT_RUN_CHANNELS_MIGRATION)
      expect(replay.status, await replay.text()).toBe(200)
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = previous
    }
    config.schema = schema
    prisma = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: new PrismaPg(pool, { schema }) }).$extends(injectUpdatedAtExtension)
  }, 240_000)

  afterAll(async () => {
    if (owned) await pool.query(`DROP SCHEMA "${schema}" CASCADE`)
    await prisma?.$disconnect()
    await pool.end()
  })

  it("exactly one of two concurrent claimers wins a fresh run, at epoch 1", async () => {
    const run = randomUUID()
    const results = await Promise.all([store().claim(run, "a", 45_000), store().claim(run, "b", 45_000)])
    expect(results.filter(Boolean)).toEqual([{ epoch: 1 }])
  })

  it("renews for the holder, refuses the loser, and a lapsed lease is taken at the next epoch", async () => {
    const run = randomUUID()
    clock = t0
    expect(await store().claim(run, "a", 1_000)).toEqual({ epoch: 1 })
    expect(await store().claim(run, "b", 1_000)).toBeNull()
    expect(await store().renew(run, "a", 1, 5_000)).toBe(true)
    expect(await store().renew(run, "b", 1, 5_000)).toBe(false)
    clock = new Date(t0.getTime() + 6_000)
    expect(await store().claim(run, "b", 1_000)).toEqual({ epoch: 2 })
    expect(await store().renew(run, "a", 1, 5_000)).toBe(false)
  })

  it("lists only lapsed leases whose run is still running, and release makes a lease adoptable at once", async () => {
    clock = t0
    const run = randomUUID()
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const { id: conversationId } = await prisma.agentConversation.create({ data: { workspaceId, userId, title: "Run channel" }, select: { id: true } })
    await prisma.agentRun.create({ data: { id: run, conversationId, workspaceId, userId, status: "RUNNING", workerTokenHash: run, deadlineAt: new Date(t0.getTime() + 3_600_000) } })
    expect(await store().claim(run, "a", 10_000)).toEqual({ epoch: 1 })
    expect(await store().listAdoptable(10)).not.toContain(run)
    await store().release(run, "a", 1)
    expect(await store().listAdoptable(10)).toContain(run)
    await prisma.agentRun.update({ where: { id: run }, data: { status: "SUCCEEDED" } })
    expect(await store().listAdoptable(10)).not.toContain(run)
  })
})
