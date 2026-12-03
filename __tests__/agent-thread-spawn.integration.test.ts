/**
 * start_agent_thread guardrails against a real PostgreSQL schema. The mocked unit test (agent-thread-spawn.test.ts) proves the
 * orchestration; this one proves the guardrails hold when the counts, the links, the grants and the run rows are REAL:
 * the per-day and per-run caps are counted by the actual SQL, the allowlist and escalation checks read real agents and grants, the
 * MCP gate reads a real workspace grant, and every refusal is checked by counting rows, not by asserting a mock was not called.
 *
 * Only the sandbox launch (the thing that would spend money) is replaced, by a spy that must never fire on a refusal.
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

const connection = vi.hoisted(() => ({ prisma: null as AppPrismaClient | null, schema: "" }))
vi.mock("@/lib/db", () => ({ default: () => connection.prisma }))
// The run fence updates the conversation with raw SQL addressed through the active schema: point it at this suite's schema.
vi.mock("@/lib/schema", async (original) => ({
  ...(await original<typeof import("@/lib/schema")>()),
  getActiveSchema: () => connection.schema,
}))

const { startAgentThread } = await import("@/lib/agent-thread-spawn")
const { runWithMcpActor } = await import("@/lib/mcp-authz")
const { applyToolGate } = await import("@/lib/mcp-tool-gates")

const databaseUrl = integrationDatabaseUrl
const LINK = "AGENT_THREAD_SPAWNED"

describe.skipIf(!databaseUrl)("start_agent_thread guardrails on a real database", () => {
  const schema = `spawn_${randomUUID().replaceAll("-", "")}`
  let pool: Pool
  let prisma: AppPrismaClient
  const ids = {} as Record<string, string>
  const launch = vi.fn(async () => ({ started: true }))
  const defer = async (task: () => Promise<unknown>) => void (await task())

  const ENV = (): Record<string, string | undefined> => ({
    AGENT_THREAD_SPAWN_ENABLED: "1",
    AGENT_THREAD_SPAWN_AGENT_IDS: [ids.agentA, ids.agentB].join(","),
    ANTHROPIC_API_KEY: "sk-ant-integration-test",
  })
  const deps = (env: Record<string, string | undefined> = ENV()) => ({ prisma, getSnapshotId: async () => "snap-1", defer, launch, origin: () => "https://compass.test", env })

  /** A live run of `agentId` in `conversationId`, keyed by a fresh credential id: what an AGENT_TURN key resolves to. */
  const liveRun = async (conversationId: string, agentId: string, over: { workspaceId?: string; deadlineAt?: Date; status?: string } = {}) => {
    const credentialId = randomUUID()
    const run = await prisma.agentRun.create({
      data: {
        conversationId,
        workspaceId: over.workspaceId ?? ids.ws,
        userId: ids.person,
        invokedByUserId: ids.person,
        agentId,
        status: over.status ?? "RUNNING",
        kind: "CHAT",
        workerTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
        apiKeyId: credentialId,
        deadlineAt: over.deadlineAt ?? new Date(Date.now() + 3600_000),
      },
    })
    return { credentialId, runId: run.id }
  }
  const actorFor = (credentialId: string, agentId: string, workspaceId = ids.ws) => ({ purpose: "AGENT_TURN" as const, userId: ids.person, agentId, credentialId, scopeWorkspaceId: workspaceId })
  const call = async (actor: ReturnType<typeof actorFor>, input: { prompt?: string; agentId?: string; workspaceId?: string } = {}, env?: Record<string, string | undefined>) => {
    const result = await runWithMcpActor(actor, () => startAgentThread({ workspaceId: input.workspaceId ?? ids.ws, prompt: input.prompt ?? "Audit the access checks", ...(input.agentId ? { agentId: input.agentId } : {}) }, deps(env)))
    // Printed for every refusal so an unexpected one names its reason in the job log (a bare "expected false to be true" does not).
    if (!result.structuredContent.ok) process.stderr.write("[spawn-integration] refused: " + result.structuredContent.message + "\n")
    return result
  }
  const code = (result: { structuredContent: { data?: unknown } }) => (result.structuredContent.data as { code?: string } | null)?.code
  const counts = async () => ({
    conversations: await prisma.agentConversation.count(),
    links: await prisma.entityLink.count({ where: { linkType: LINK } }),
    runs: await prisma.agentRun.count(),
  })
  /** A fresh parent thread with a live run of agent A, so each test starts from a clean tree. */
  const freshParent = async (agentId = ids.agentA) => {
    const conversation = await prisma.agentConversation.create({ data: { workspaceId: ids.ws, userId: ids.person, title: "Parent " + randomUUID().slice(0, 6) } })
    return { conversationId: conversation.id, ...(await liveRun(conversation.id, agentId)) }
  }
  const expectRefusedWithNothingCreated = async (action: () => Promise<{ structuredContent: { ok: boolean; data?: unknown } }>, expectedCode: string) => {
    const before = await counts()
    const launchedBefore = launch.mock.calls.length
    const result = await action()
    expect(result.structuredContent.ok).toBe(false)
    expect(code(result)).toBe(expectedCode)
    expect(await counts()).toEqual(before)
    expect(launch.mock.calls.length).toBe(launchedBefore) // a refusal never reaches the sandbox
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!)
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/compass_e2e" || url.searchParams.has("schema")) throw new Error("Requires isolated local compass_e2e")
    pool = new Pool({ connectionString: databaseUrl, max: 6 })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    url.searchParams.set("schema", schema)
    execFileSync("pnpm", ["exec", "prisma", "db", "push", "--url", url.toString()], { stdio: "pipe", timeout: 120_000 })
    prisma = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: new PrismaPg(pool, { schema }) }).$extends(injectUpdatedAtExtension) as unknown as AppPrismaClient
    connection.prisma = prisma
    connection.schema = schema

    const org = await prisma.organization.create({ data: { slug: "spawn-org", name: "Org" } })
    const person = await prisma.user.create({ data: { email: "person@spawn.dev", name: "Person" } })
    const stranger = await prisma.user.create({ data: { email: "stranger@spawn.dev", name: "Stranger" } })
    const ws = await prisma.workspace.create({ data: { organizationId: org.id, slug: "a", name: "A" } })
    const ws2 = await prisma.workspace.create({ data: { organizationId: org.id, slug: "b", name: "B" } })
    Object.assign(ids, { org: org.id, person: person.id, stranger: stranger.id, ws: ws.id, ws2: ws2.id })
    for (const workspaceId of [ws.id, ws2.id]) await prisma.workspaceMember.create({ data: { workspaceId, userId: person.id, role: "MEMBER" } })

    const agent = async (key: string, over: Record<string, unknown> = {}) => {
      // A roomy concurrent-run cap: every test leaves its live parent run behind, and those count against the agent.
      const row = await prisma.agent.create({ data: { name: "Agent " + key, kind: "CLOUD", ownerType: "USER", ownerUserId: person.id, status: "ACTIVE", maxConcurrentRuns: 50, ...over } as never })
      ids[key] = row.id
      for (const workspaceId of [ws.id, ws2.id]) await prisma.agentWorkspaceGrant.create({ data: { agentId: row.id, workspaceId, access: "WRITE", grantedByUserId: person.id } })
    }
    await agent("agentA") // the calling agent; allowlisted
    await agent("agentB") // allowlisted, a second agent of the same person
    await agent("agentC") // NOT allowlisted
    await agent("agentReadOnly") // READ grant only (set below)
    await agent("agentStranger", { ownerUserId: stranger.id }) // somebody else's agent
    await prisma.agentWorkspaceGrant.updateMany({ where: { agentId: ids.agentReadOnly }, data: { access: "READ" } })
  }, 240_000)

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined)
      await pool.end()
    }
  })

  beforeEach(() => {
    launch.mockClear()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "info").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.AGENT_MAX_TURNS_PER_DAY
  })

  it("is OFF by default: with the flag unset a perfectly valid call creates nothing", async () => {
    const parent = await freshParent()
    for (const flag of [undefined, "", "0", "false"]) {
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), {}, { ...ENV(), AGENT_THREAD_SPAWN_ENABLED: flag }), "SPAWN_DISABLED")
    }
  })

  it("starts a thread for an allowlisted agent, with the audit record on the link and the run attributed to the same person", async () => {
    const parent = await freshParent()
    const before = await counts()
    const result = await call(actorFor(parent.credentialId, ids.agentA))
    expect(result.structuredContent.ok).toBe(true)
    const after = await counts()
    expect(after).toEqual({ conversations: before.conversations + 1, links: before.links + 1, runs: before.runs + 1 })

    const { threadId, runId } = result.structuredContent.data as { threadId: string; runId: string }
    const link = await prisma.entityLink.findFirstOrThrow({ where: { linkType: LINK, toId: threadId } })
    expect(link).toMatchObject({ fromId: parent.conversationId, workspaceId: ids.ws, source: "AGENT", createdById: ids.person })
    expect(JSON.parse(link.attrs ?? "{}")).toEqual({ callerAgentId: ids.agentA, callerRunId: parent.runId, childAgentId: ids.agentA })

    const child = await prisma.agentConversation.findFirstOrThrow({ where: { id: threadId } })
    expect(child).toMatchObject({ userId: ids.person, workspaceId: ids.ws })
    expect(child.visibility).not.toBe("WORKSPACE")
    const run = await prisma.agentRun.findFirstOrThrow({ where: { id: runId } })
    expect(run).toMatchObject({ agentId: ids.agentA, userId: ids.person, invokedByUserId: ids.person, conversationId: threadId, status: "QUEUED" })
    expect(launch).toHaveBeenCalledTimes(1)
  })

  describe("who may call", () => {
    it("refuses an agent that is not on the allowlist, even with a live run and a WRITE grant", async () => {
      const parent = await freshParent(ids.agentC)
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentC)), "AGENT_NOT_ALLOWED")
    })

    it("refuses starting an agent that is not on the allowlist", async () => {
      const parent = await freshParent()
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), { agentId: ids.agentC }), "TARGET_AGENT_NOT_ALLOWED")
    })

    it("refuses with an empty allowlist even though the flag is on", async () => {
      const parent = await freshParent()
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), {}, { ...ENV(), AGENT_THREAD_SPAWN_AGENT_IDS: "" }), "AGENT_NOT_ALLOWED")
    })

    it("refuses the built-in assistant, a person and the service key", async () => {
      const parent = await freshParent()
      for (const actor of [
        { purpose: "AGENT_TURN" as const, userId: ids.person, agentId: null, credentialId: parent.credentialId, scopeWorkspaceId: ids.ws },
        { purpose: "USER" as const, userId: ids.person, agentId: null, credentialId: parent.credentialId, scopeWorkspaceId: ids.ws },
        { purpose: "SERVICE" as const, userId: null, agentId: null, credentialId: parent.credentialId, scopeWorkspaceId: ids.ws },
      ]) {
        await expectRefusedWithNothingCreated(() => call(actor as never), "NOT_A_NAMED_AGENT")
      }
    })

    it("refuses an agent holding only a READ grant at the MCP gate (no WRITE permission)", async () => {
      const gateActor = { purpose: "AGENT_TURN" as const, userId: ids.person, agentId: ids.agentReadOnly, credentialId: randomUUID(), agentRunId: randomUUID(), scopeWorkspaceId: ids.ws }
      await expect(applyToolGate("start_agent_thread", gateActor, { workspaceId: ids.ws })).rejects.toThrow(/not found or access denied/)
      // The same agent is allowed to READ threads, so the refusal above is about WRITE and not a broken fixture.
      await expect(applyToolGate("list_agent_threads", { ...gateActor }, { workspaceId: ids.ws })).resolves.toBeUndefined()
      // And an agent with a WRITE grant passes the gate.
      await expect(applyToolGate("start_agent_thread", { ...gateActor, agentId: ids.agentA }, { workspaceId: ids.ws })).resolves.toBeUndefined()
    })

    it("refuses when the calling run is dead: expired deadline, finished status, or a key that belongs to no run", async () => {
      const conversation = await prisma.agentConversation.create({ data: { workspaceId: ids.ws, userId: ids.person, title: "Dead" } })
      const expired = await liveRun(conversation.id, ids.agentA, { deadlineAt: new Date(Date.now() - 1000) })
      const finished = await liveRun(conversation.id, ids.agentA, { status: "SUCCEEDED" })
      for (const credentialId of [expired.credentialId, finished.credentialId, randomUUID()]) {
        await expectRefusedWithNothingCreated(() => call(actorFor(credentialId, ids.agentA)), "NO_LIVE_RUN")
      }
    })

    it("refuses a live run of a different agent (a key cannot be borrowed across agents)", async () => {
      const parent = await freshParent(ids.agentB)
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA)), "NO_LIVE_RUN")
    })

    it("refuses across workspaces: a live run in another workspace cannot start a thread here", async () => {
      const other = await prisma.agentConversation.create({ data: { workspaceId: ids.ws2, userId: ids.person, title: "Elsewhere" } })
      const run = await liveRun(other.id, ids.agentA, { workspaceId: ids.ws2 })
      await expectRefusedWithNothingCreated(() => call(actorFor(run.credentialId, ids.agentA, ids.ws)), "NO_LIVE_RUN")
      await expectRefusedWithNothingCreated(() => call(actorFor(run.credentialId, ids.agentA, ids.ws2), { workspaceId: ids.ws }), "WORKSPACE_MISMATCH")
    })

    it("refuses an agent the person is not allowed to run (somebody else's agent), without creating anything", async () => {
      const parent = await freshParent()
      const env = { ...ENV(), AGENT_THREAD_SPAWN_AGENT_IDS: [ids.agentA, ids.agentStranger].join(",") }
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), { agentId: ids.agentStranger }, env), "AGENT_NOT_INVOKABLE")
    })
  })

  describe("agent run caps (unchanged, and still applied to started threads)", () => {
    it("refuses when the agent is at its own concurrent-run cap, and creates nothing", async () => {
      const parent = await freshParent()
      const live = await prisma.agentRun.count({ where: { agentId: ids.agentA, status: { in: ["QUEUED", "RUNNING"] } } })
      await prisma.agent.update({ where: { id: ids.agentA }, data: { maxConcurrentRuns: live } })
      try {
        await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA)), "AGENT_CAP_REACHED")
      } finally {
        await prisma.agent.update({ where: { id: ids.agentA }, data: { maxConcurrentRuns: 50 } })
      }
    })
  })

  describe("no escalation", () => {
    it("refuses starting an agent that holds an organization admin grant the caller lacks, and allows it once the caller holds it too", async () => {
      const parent = await freshParent()
      await prisma.agentOrgAdminGrant.create({ data: { agentId: ids.agentB, organizationId: ids.org, capability: "SCORING_MODEL_ADMIN", grantedByUserId: ids.person } })
      try {
        await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), { agentId: ids.agentB }), "ESCALATION")
        await prisma.agentOrgAdminGrant.create({ data: { agentId: ids.agentA, organizationId: ids.org, capability: "SCORING_MODEL_ADMIN", grantedByUserId: ids.person } })
        expect((await call(actorFor(parent.credentialId, ids.agentA), { agentId: ids.agentB })).structuredContent.ok).toBe(true)
      } finally {
        await prisma.agentOrgAdminGrant.deleteMany({ where: { organizationId: ids.org } })
      }
    })

    it("refuses starting an agent with a bigger sandbox than the caller's", async () => {
      const parent = await freshParent()
      await prisma.agent.update({ where: { id: ids.agentB }, data: { sandboxClass: "DEVELOPER" } })
      try {
        await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), { agentId: ids.agentB }), "ESCALATION")
      } finally {
        await prisma.agent.update({ where: { id: ids.agentB }, data: { sandboxClass: null } })
      }
    })

    it("allows starting another allowlisted agent that is no more privileged", async () => {
      const parent = await freshParent()
      const result = await call(actorFor(parent.credentialId, ids.agentA), { agentId: ids.agentB })
      expect(result.structuredContent.ok).toBe(true)
      const link = await prisma.entityLink.findFirstOrThrow({ where: { linkType: LINK, fromId: parent.conversationId } })
      expect(JSON.parse(link.attrs ?? "{}")).toMatchObject({ callerAgentId: ids.agentA, childAgentId: ids.agentB })
    })
  })

  describe("limits, counted from real rows", () => {
    it("depth: a started thread cannot start threads by default, and can when the depth is explicitly raised", async () => {
      const parent = await freshParent()
      const first = await call(actorFor(parent.credentialId, ids.agentA))
      expect(first.structuredContent.ok).toBe(true)
      const { threadId, runId } = first.structuredContent.data as { threadId: string; runId: string }
      // The child's run is now live under a credential of its own: it is the caller of the next spawn.
      const childKey = randomUUID()
      await prisma.agentRun.update({ where: { id: runId }, data: { apiKeyId: childKey, status: "RUNNING" } })

      await expectRefusedWithNothingCreated(() => call(actorFor(childKey, ids.agentA)), "DEPTH_LIMIT")
      const raised = { ...ENV(), AGENT_THREAD_SPAWN_MAX_DEPTH: "2" }
      const grandchild = await call(actorFor(childKey, ids.agentA), {}, raised)
      expect(grandchild.structuredContent.ok).toBe(true)
      expect(grandchild.structuredContent.data).toMatchObject({ parentId: threadId, depth: 2 })
      // A hostile setting cannot go past the ceiling of 3, and depth 2 stops at its own limit.
      const gcKey = randomUUID()
      await prisma.agentRun.update({ where: { id: (grandchild.structuredContent.data as { runId: string }).runId }, data: { apiKeyId: gcKey, status: "RUNNING" } })
      await expectRefusedWithNothingCreated(() => call(actorFor(gcKey, ids.agentA), {}, raised), "DEPTH_LIMIT")
    })

    it("per run: at most the configured number of threads, then a refusal that creates nothing", async () => {
      const parent = await freshParent()
      const env = { ...ENV(), AGENT_THREAD_SPAWN_MAX_PER_RUN: "2" }
      expect((await call(actorFor(parent.credentialId, ids.agentA), {}, env)).structuredContent.ok).toBe(true)
      expect((await call(actorFor(parent.credentialId, ids.agentA), {}, env)).structuredContent.ok).toBe(true)
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), {}, env), "RUN_LIMIT")
      expect(await prisma.entityLink.count({ where: { linkType: LINK, fromId: parent.conversationId } })).toBe(2)
    })

    it("per tree: the default of 5 descendants under one root is enforced", async () => {
      const parent = await freshParent()
      const env = { ...ENV(), AGENT_THREAD_SPAWN_MAX_PER_RUN: "10" }
      for (let i = 0; i < 5; i += 1) expect((await call(actorFor(parent.credentialId, ids.agentA), {}, env)).structuredContent.ok, `spawn ${i + 1}`).toBe(true)
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), {}, env), "TREE_LIMIT")
    })

    it("per day: counts this person's links in the trailing 24 hours only, in this workspace only", async () => {
      const mk = async (title: string) => (await prisma.agentConversation.create({ data: { workspaceId: ids.ws, userId: ids.person, title } })).id
      const seed = async (createdById: string | null, ageHours: number, workspaceId = ids.ws) => {
        const parentId = await mk("old parent")
        const childId = await mk("old child")
        await prisma.entityLink.create({
          data: { workspaceId, linkType: LINK, fromType: "AGENT_CONVERSATION", fromId: parentId, toType: "AGENT_CONVERSATION", toId: childId, origin: "DIRECT", source: "AGENT", createdById, createdAt: new Date(Date.now() - ageHours * 3600_000) },
        })
      }
      // 2 recent for this person count; an old one (30h), one for somebody else and one in another workspace do not.
      await seed(ids.person, 1)
      await seed(ids.person, 2)
      await seed(ids.person, 30)
      await seed(ids.stranger, 1)
      await seed(ids.person, 1, ids.ws2)
      const parent = await freshParent()
      const count = (await prisma.entityLink.count({ where: { linkType: LINK, createdById: ids.person, workspaceId: ids.ws, createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } } }))
      const recentBefore = count
      const env = { ...ENV(), AGENT_THREAD_SPAWN_MAX_PER_DAY: String(recentBefore + 1), AGENT_THREAD_SPAWN_MAX_PER_RUN: "10", AGENT_THREAD_SPAWN_MAX_PER_TREE: "25" }
      expect((await call(actorFor(parent.credentialId, ids.agentA), {}, env)).structuredContent.ok).toBe(true) // reaches the cap exactly
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), {}, env), "DAY_LIMIT")
    })
  })

  describe("daily usage allowance", () => {
    const seedTurns = async (n: number) => {
      const conversation = await prisma.agentConversation.create({ data: { workspaceId: ids.ws, userId: ids.person, title: "Usage" } })
      for (let i = 0; i < n; i += 1) await prisma.agentMessage.create({ data: { conversationId: conversation.id, role: "assistant", content: "x", costUsd: 0, authorUserId: ids.person } })
    }

    it("agent-started threads stop at a fraction of the daily turn cap, leaving the rest for the person", async () => {
      const used = await prisma.agentMessage.count({ where: { role: "assistant", authorUserId: ids.person } })
      process.env.AGENT_MAX_TURNS_PER_DAY = String(used + 10) // 10 turns of headroom in total
      const parent = await freshParent()
      const env = { ...ENV(), AGENT_THREAD_SPAWN_MAX_PER_RUN: "10", AGENT_THREAD_SPAWN_MAX_PER_TREE: "25", AGENT_THREAD_SPAWN_MAX_PER_DAY: "200" }
      // used + 7 of used + 10 is under 80% only if the fraction is applied to the whole cap, so seed up to just under, then over.
      const cap = used + 10
      const target = Math.ceil(cap * 0.8) - 1 // one under the 80% line
      await seedTurns(target - used)
      expect((await call(actorFor(parent.credentialId, ids.agentA), {}, env)).structuredContent.ok).toBe(true)
      await seedTurns(1) // now exactly at 80%
      await expectRefusedWithNothingCreated(() => call(actorFor(parent.credentialId, ids.agentA), {}, env), "USER_LIMIT_REACHED")
      // The person's own turn is still allowed at that usage: the reserve is for them.
      const { checkAgentUsageLimit } = await import("@/lib/agent-limits")
      expect((await checkAgentUsageLimit(ids.person)).allowed).toBe(true)
    })
  })
})
