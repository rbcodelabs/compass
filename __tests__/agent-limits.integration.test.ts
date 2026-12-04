/**
 * Real-Postgres integration tests for `lib/agent-limits.ts` incremental spend queries.
 *
 * The unit tests mock `prisma.agentMessage.findMany`; this suite proves the actual SQL — including
 * `distinct: ["conversationId"]` + `orderBy: [{ createdAt: "desc" }, { id: "desc" }]` for pre-window baselines,
 * `costUsd: { gt: 0 }` filtering, shared-conversation attribution (`authorUserId` + owner fallback),
 * `AGENT_SPEND_CAP_MODE`, and `capFraction` — behaves accurately against PostgreSQL.
 *
 * Set INTEGRATION_TEST_DATABASE_URL to an isolated localhost compass_e2e URL (no ?schema=) to enable; skipped otherwise.
 */
import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { Prisma, PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { Pool } from "pg"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { AppPrismaClient } from "@/lib/db"
import { injectUpdatedAtExtension } from "@/lib/prisma-updated-at"
import { integrationDatabaseUrl } from "@/__tests__/helpers/integration-database"

process.env.DATABASE_URL ??= integrationDatabaseUrl
delete process.env.VERCEL

const connection = vi.hoisted(() => ({ prisma: null as AppPrismaClient | null }))
vi.mock("@/lib/db", () => ({ default: () => connection.prisma }))

const { checkAgentUsageLimit, remainingAgentSpendUsd } = await import("@/lib/agent-limits")

const databaseUrl = integrationDatabaseUrl
const HOUR_MS = 60 * 60 * 1000

describe.skipIf(!databaseUrl)("agent-limits incremental spend on a real database", () => {
  const schema = `limits_${randomUUID().replaceAll("-", "")}`
  let pool: Pool
  let prisma: AppPrismaClient
  let workspaceId: string
  let aliceId: string
  let bobId: string

  const savedEnv: Record<string, string | undefined> = {}
  const envKeys = ["AGENT_MAX_COST_USD_PER_DAY", "AGENT_MAX_TURNS_PER_DAY", "AGENT_SPEND_CAP_MODE", "AGENT_MODEL_PROVIDER", "AGENT_HARNESS"] as const

  beforeAll(async () => {
    const url = new URL(databaseUrl!)
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/compass_e2e" || url.searchParams.has("schema")) {
      throw new Error("Requires isolated local compass_e2e")
    }
    pool = new Pool({ connectionString: databaseUrl, max: 6 })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    url.searchParams.set("schema", schema)
    execFileSync("pnpm", ["exec", "prisma", "db", "push", "--url", url.toString()], { stdio: "pipe", timeout: 120_000 })
    prisma = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: new PrismaPg(pool, { schema }) }).$extends(injectUpdatedAtExtension) as unknown as AppPrismaClient
    connection.prisma = prisma

    const org = await prisma.organization.create({ data: { slug: "limits-org", name: "Limits Org" } })
    const alice = await prisma.user.create({ data: { email: "alice@limits.dev", name: "Alice" } })
    const bob = await prisma.user.create({ data: { email: "bob@limits.dev", name: "Bob" } })
    const ws = await prisma.workspace.create({ data: { organizationId: org.id, slug: "ws", name: "WS" } })
    workspaceId = ws.id
    aliceId = alice.id
    bobId = bob.id
  }, 240_000)

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined)
      await pool.end()
    }
  })

  beforeEach(async () => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    await prisma.agentMessage.deleteMany()
    await prisma.agentConversation.deleteMany()
  })

  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  async function createConversation(ownerId: string, title = "Thread") {
    return prisma.agentConversation.create({
      data: { workspaceId, userId: ownerId, title, updatedAt: new Date() },
      select: { id: true },
    })
  }

  async function addTurn(opts: {
    conversationId: string
    costUsd: number | null
    authorUserId?: string | null
    createdAt: Date
    role?: string
  }) {
    return prisma.agentMessage.create({
      data: {
        conversationId: opts.conversationId,
        role: opts.role ?? "assistant",
        content: "ok",
        costUsd: opts.costUsd,
        authorUserId: opts.authorUserId === undefined ? aliceId : opts.authorUserId,
        createdAt: opts.createdAt,
      },
      select: { id: true },
    })
  }

  it("computes incremental spend for a multi-turn resumed session instead of summing running totals", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    const conv = await createConversation(aliceId)
    const now = Date.now()
    // 10 turns at $0.90 each: running totals 0.9 .. 9.0. Naive sum = $49.50; real spend = $9.00.
    for (let i = 1; i <= 10; i++) {
      await addTurn({ conversationId: conv.id, costUsd: i * 0.9, createdAt: new Date(now - (11 - i) * 60_000) })
    }
    expect(await checkAgentUsageLimit(aliceId)).toEqual({ allowed: true })
    expect(await remainingAgentSpendUsd(aliceId)).toBeCloseTo(1.0)
  })

  it("uses the latest positive pre-window total as baseline and ignores pre-window null/zero rows", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "2"
    const conv = await createConversation(aliceId)
    const now = Date.now()
    // Pre-window turns: $2.00, then $10.00, then a swept/failed null row, then a $0 failed row.
    await addTurn({ conversationId: conv.id, costUsd: 2.0, createdAt: new Date(now - 30 * HOUR_MS) })
    await addTurn({ conversationId: conv.id, costUsd: 10.0, createdAt: new Date(now - 27 * HOUR_MS) })
    await addTurn({ conversationId: conv.id, costUsd: null, createdAt: new Date(now - 26 * HOUR_MS) })
    await addTurn({ conversationId: conv.id, costUsd: 0, createdAt: new Date(now - 25 * HOUR_MS) })
    // First turn inside the 24h window resumes at $10.75 -> real delta is $0.75.
    await addTurn({ conversationId: conv.id, costUsd: 10.75, createdAt: new Date(now - 1 * HOUR_MS) })

    expect(await checkAgentUsageLimit(aliceId)).toEqual({ allowed: true })
    expect(await remainingAgentSpendUsd(aliceId)).toBeCloseTo(1.25)
  })

  it("handles session resets, mid-session failed/zero/null turns, and duplicate totals without double counting", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    const conv = await createConversation(aliceId)
    const now = Date.now()
    // Session 1: $3.00 -> swept null -> failed $0 -> duplicate $3.00 -> resumed $4.00 (total $4.00)
    // Session 2 (reset): $1.50 -> $2.25 (total $2.25). Combined real spend = $6.25.
    const timeline: Array<number | null> = [3.0, null, 0, 3.0, 4.0, 1.5, 2.25]
    for (let i = 0; i < timeline.length; i++) {
      await addTurn({ conversationId: conv.id, costUsd: timeline[i], createdAt: new Date(now - (timeline.length - i) * 60_000) })
    }
    expect(await checkAgentUsageLimit(aliceId)).toEqual({ allowed: true })
    expect(await remainingAgentSpendUsd(aliceId)).toBeCloseTo(3.75)
  })

  it("attributes shared-conversation deltas to each author and falls back to owner for legacy null-author rows", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    const conv = await createConversation(aliceId)
    const now = Date.now()
    // Legacy turn (authorUserId: null -> Alice, owner): $1.00
    await addTurn({ conversationId: conv.id, costUsd: 1.0, authorUserId: null, createdAt: new Date(now - 4 * 60_000) })
    // Bob's turn moves running total from $1.00 -> $7.00 ($6.00 Bob's spend)
    await addTurn({ conversationId: conv.id, costUsd: 7.0, authorUserId: bobId, createdAt: new Date(now - 3 * 60_000) })
    // Alice's turn moves running total from $7.00 -> $8.50 ($1.50 Alice's spend; Alice total = $2.50)
    await addTurn({ conversationId: conv.id, costUsd: 8.5, authorUserId: aliceId, createdAt: new Date(now - 2 * 60_000) })

    expect(await remainingAgentSpendUsd(aliceId)).toBeCloseTo(7.5)
    expect(await remainingAgentSpendUsd(bobId)).toBeCloseTo(4.0)
  })

  it("sums incremental spend across multiple conversations with distinct pre-window baselines", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "5"
    const c1 = await createConversation(aliceId, "C1")
    const c2 = await createConversation(aliceId, "C2")
    const now = Date.now()
    // C1: baseline $20 -> window $22.50 ($2.50 real spend)
    await addTurn({ conversationId: c1.id, costUsd: 20.0, createdAt: new Date(now - 28 * HOUR_MS) })
    await addTurn({ conversationId: c1.id, costUsd: 22.5, createdAt: new Date(now - 2 * HOUR_MS) })
    // C2: no baseline -> window $1.00, $2.50 ($2.50 real spend). Combined = $5.00 -> hits cap!
    await addTurn({ conversationId: c2.id, costUsd: 1.0, createdAt: new Date(now - 2 * HOUR_MS) })
    await addTurn({ conversationId: c2.id, costUsd: 2.5, createdAt: new Date(now - 1 * HOUR_MS) })

    expect(await remainingAgentSpendUsd(aliceId)).toBeCloseTo(0)
    const result = await checkAgentUsageLimit(aliceId)
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/spend limit/)
  })

  it("respects capFraction and AGENT_SPEND_CAP_MODE against real incremental spend", async () => {
    process.env.AGENT_MAX_COST_USD_PER_DAY = "10"
    const conv = await createConversation(aliceId)
    const now = Date.now()
    // Real spend $8.50 (running totals 3.0, 6.0, 8.5)
    await addTurn({ conversationId: conv.id, costUsd: 3.0, createdAt: new Date(now - 3 * 60_000) })
    await addTurn({ conversationId: conv.id, costUsd: 6.0, createdAt: new Date(now - 2 * 60_000) })
    await addTurn({ conversationId: conv.id, costUsd: 8.5, createdAt: new Date(now - 1 * 60_000) })

    // Human turn allowed ($8.50 < $10), agent-started thread at 80% ($8.00) blocked.
    expect((await checkAgentUsageLimit(aliceId)).allowed).toBe(true)
    expect((await checkAgentUsageLimit(aliceId, { capFraction: 0.8 })).allowed).toBe(false)

    // Under api-key-only on claude-subscription, dollar cap is skipped even at 80%.
    process.env.AGENT_SPEND_CAP_MODE = "api-key-only"
    process.env.AGENT_MODEL_PROVIDER = "claude-subscription"
    expect((await checkAgentUsageLimit(aliceId, { capFraction: 0.8 })).allowed).toBe(true)
    expect(await remainingAgentSpendUsd(aliceId)).toBe(10)
  })
})
