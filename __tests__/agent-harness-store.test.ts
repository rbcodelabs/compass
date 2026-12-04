import { describe, expect, it, vi } from "vitest"
import { enabledAgentHarnesses, parseAgentHarness, resolveEffectiveAgentHarness } from "@/lib/agent-harness"
import { loadAgentHarnesses, readAgentHarness, resolveRunHarness } from "@/lib/agent-harness-store"
import type { AppPrismaClient } from "@/lib/db"

describe("parseAgentHarness, enabledAgentHarnesses, and resolveEffectiveAgentHarness", () => {
  it("parses only exact harness identifiers", () => {
    expect(parseAgentHarness("claude")).toBe("claude")
    expect(parseAgentHarness(" AntiGravity ")).toBe("antigravity")
    expect(parseAgentHarness("opencode-acp")).toBe("opencode-acp")
    expect(parseAgentHarness("unknown")).toBeNull()
    expect(parseAgentHarness("")).toBeNull()
    expect(parseAgentHarness(null)).toBeNull()
  })

  it("defaults enabledAgentHarnesses to the deployment default only, and merges AGENT_ENABLED_HARNESSES cleanly", () => {
    expect(enabledAgentHarnesses({})).toEqual(["claude"])
    expect(enabledAgentHarnesses({ AGENT_HARNESS: "antigravity" })).toEqual(["antigravity"])
    expect(enabledAgentHarnesses({ AGENT_HARNESS: "claude", AGENT_ENABLED_HARNESSES: "antigravity, opencode-acp, claude, bogus" })).toEqual([
      "claude",
      "antigravity",
      "opencode-acp",
    ])
  })

  it("fails closed when an agent requests a harness not in AGENT_ENABLED_HARNESSES", () => {
    expect(resolveEffectiveAgentHarness({ agentHarness: null, env: {} })).toEqual({ ok: true, harness: "claude" })
    expect(
      resolveEffectiveAgentHarness({ agentHarness: "antigravity", env: { AGENT_ENABLED_HARNESSES: "claude,antigravity" } }),
    ).toEqual({ ok: true, harness: "antigravity" })
    const denied = resolveEffectiveAgentHarness({ agentHarness: "antigravity", env: {} })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.code).toBe("HARNESS_DISABLED")
  })
})

describe("agent-harness-store (migration 133 tolerant reads)", () => {
  it("reads configured harnesses and degrades cleanly to null/empty Map if column is missing", async () => {
    const prisma = {
      agent: {
        findUnique: vi.fn(async () => ({ harness: "antigravity" })),
        findMany: vi.fn(async () => [
          { id: "a1", harness: "antigravity" },
          { id: "a2", harness: null },
          { id: "a3", harness: "opencode-acp" },
        ]),
      },
    } as unknown as AppPrismaClient

    expect(await readAgentHarness(prisma, "a1")).toBe("antigravity")
    const map = await loadAgentHarnesses(prisma, ["a1", "a2", "a3"])
    expect(map.get("a1")).toBe("antigravity")
    expect(map.get("a2")).toBeNull()
    expect(map.get("a3")).toBe("opencode-acp")

    const res = await resolveRunHarness(prisma, { agentId: "a1", env: { AGENT_ENABLED_HARNESSES: "claude,antigravity" } })
    expect(res).toEqual({ ok: true, harness: "antigravity" })

    // Simulate unapplied migration 133 (missing column P2022)
    const missingColPrisma = {
      agent: {
        findUnique: vi.fn(async () => {
          throw Object.assign(new Error("column harness does not exist"), { code: "P2022" })
        }),
        findMany: vi.fn(async () => {
          throw Object.assign(new Error("column harness does not exist"), { code: "P2022" })
        }),
      },
    } as unknown as AppPrismaClient

    expect(await readAgentHarness(missingColPrisma, "a1")).toBeNull()
    expect((await loadAgentHarnesses(missingColPrisma, ["a1"])).size).toBe(0)
    expect(await resolveRunHarness(missingColPrisma, { agentId: "a1", env: {} })).toEqual({ ok: true, harness: "claude" })
  })
})
