import { describe, expect, it, vi } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { assertAgentRunChannelsMigration } from "@/lib/migrations/agent-run-channels"

/** Static guards and the postcondition for 132_agent_run_channels (the SQL file is what reaches Aurora DSQL / Postgres). */
const ROOT = process.cwd()
const NAME = "132_agent_run_channels"
const runner = readFileSync(path.join(ROOT, "lib/migrations/runner.ts"), "utf-8")
const schema = readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf-8")
const sqlPath = path.join(ROOT, "prisma/migrations", NAME, "migration.sql")
const sql = existsSync(sqlPath) ? readFileSync(sqlPath, "utf-8").split("\n").map((line) => line.replace(/--.*$/, "")).join("\n") : ""
const statements = sql.split(";").map((s) => s.trim()).filter(Boolean)

describe(NAME, () => {
  it("is one table and one async index, with no foreign key, backfill or ASC/DESC (DSQL rules)", () => {
    expect(statements).toHaveLength(2)
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS agent_run_channels \(/i)
    expect(statements[1]).toMatch(/^CREATE INDEX ASYNC IF NOT EXISTS idx_agent_run_channels_expires ON agent_run_channels\(expires_at\)$/i)
    expect(sql).not.toMatch(/REFERENCES|\bUPDATE\b|\bINSERT\b|DROP|\bASC\b|\bDESC\b/i)
    for (const column of ["run_id UUID PRIMARY KEY", "owner_id VARCHAR(100) NOT NULL", "epoch INTEGER NOT NULL DEFAULT 1", "expires_at TIMESTAMP(3) NOT NULL"]) expect(statements[0]).toContain(column)
  })

  it("is the next migration after upstream's 131 and is registered exactly once", () => {
    expect([...runner.matchAll(new RegExp(`name:\\s*"${NAME}"`, "g"))]).toHaveLength(1)
    expect(runner.indexOf(`name: "${NAME}"`)).toBeGreaterThan(runner.indexOf('name: "131_workspace_import_recovery"'))
  })

  it("waits for the async index build and tolerates the no-job IF NOT EXISTS replay", () => {
    expect(runner).toMatch(new RegExp(`const ASYNC_WAIT_MIGRATIONS = \\[[^\\]]*"${NAME}"`))
    expect(runner).toMatch(new RegExp(`\\["049_agent_identity"[^\\]]*"${NAME}"[^\\]]*\\]\\.includes\\(migration\\.name\\)`))
  })

  it("verifies the catalog before the receipt", () => {
    const assertion = runner.indexOf("migration.name === AGENT_RUN_CHANNELS_MIGRATION) await assertAgentRunChannelsMigration")
    expect(assertion).toBeGreaterThan(-1)
    expect(assertion).toBeLessThan(runner.indexOf('UPDATE "${schema}"._prisma_migrations SET finished_at = CURRENT_TIMESTAMP'))
  })

  it("has a matching Prisma model with the same columns and no relation", () => {
    const model = schema.match(/model AgentRunChannel \{[\s\S]*?\n\}/)?.[0] ?? ""
    expect(model).toContain('@@map("agent_run_channels")')
    for (const column of ["run_id", "owner_id", "expires_at", "created_at", "updated_at"]) expect(model).toContain(`@map("${column}")`)
    expect(model).toMatch(/epoch\s+Int\s+@default\(1\)/)
    expect(model).not.toMatch(/@relation/)
  })

  describe("postcondition", () => {
    const columns = (overrides: Record<string, Record<string, unknown>> = {}) =>
      [
        ["run_id", "uuid"],
        ["owner_id", "character varying"],
        ["epoch", "integer"],
        ["expires_at", "timestamp without time zone"],
        ["created_at", "timestamp without time zone"],
        ["updated_at", "timestamp without time zone"],
      ].map(([column_name, data_type]) => ({ column_name, data_type, is_nullable: "NO", ...overrides[column_name!] }))
    const index = (overrides: Record<string, unknown> = {}) => ({ valid: true, ready: true, unique: false, table_name: "agent_run_channels", column_count: 1, columns: ["expires_at"], predicate: null, expression: null, ...overrides })
    const client = (cols: unknown[], key: unknown[], indexRows: unknown[]) => ({ query: vi.fn().mockResolvedValueOnce({ rows: cols }).mockResolvedValueOnce({ rows: key }).mockResolvedValueOnce({ rows: indexRows }) }) as never
    const pk = [{ column_name: "run_id" }]

    it("passes for the shape the migration creates", async () => {
      await expect(assertAgentRunChannelsMigration(client(columns(), pk, [index()]), "compass")).resolves.toBeUndefined()
    })

    it("fails closed on a missing, retyped or nullable column", async () => {
      await expect(assertAgentRunChannelsMigration(client(columns().slice(1), pk, [index()]), "compass")).rejects.toThrow(/agent_run_channels\.run_id/)
      await expect(assertAgentRunChannelsMigration(client(columns({ epoch: { data_type: "bigint" } }), pk, [index()]), "compass")).rejects.toThrow(/agent_run_channels\.epoch/)
      await expect(assertAgentRunChannelsMigration(client(columns({ expires_at: { is_nullable: "YES" } }), pk, [index()]), "compass")).rejects.toThrow(/agent_run_channels\.expires_at/)
    })

    it("fails closed on a missing or wrong primary key", async () => {
      await expect(assertAgentRunChannelsMigration(client(columns(), [], [index()]), "compass")).rejects.toThrow(/primary key/)
      await expect(assertAgentRunChannelsMigration(client(columns(), [{ column_name: "owner_id" }], [index()]), "compass")).rejects.toThrow(/primary key/)
    })

    it("fails closed on an index that is missing, still building, or a same-named object with the wrong definition", async () => {
      await expect(assertAgentRunChannelsMigration(client(columns(), pk, []), "compass")).rejects.toThrow(/missing/)
      await expect(assertAgentRunChannelsMigration(client(columns(), pk, [index({ valid: false })]), "compass")).rejects.toThrow(/not ready/)
      await expect(assertAgentRunChannelsMigration(client(columns(), pk, [index({ ready: false })]), "compass")).rejects.toThrow(/not ready/)
      await expect(assertAgentRunChannelsMigration(client(columns(), pk, [index({ unique: true })]), "compass")).rejects.toThrow(/drifted/)
      await expect(assertAgentRunChannelsMigration(client(columns(), pk, [index({ columns: ["owner_id"] })]), "compass")).rejects.toThrow(/drifted/)
      await expect(assertAgentRunChannelsMigration(client(columns(), pk, [index({ table_name: "agent_runs" })]), "compass")).rejects.toThrow(/drifted/)
    })
  })
})
