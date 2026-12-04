import { describe, expect, it, vi } from "vitest"
import {
  enabledAgentHarnesses,
  inferHarnessFromModel,
  parseAgentHarness,
  resolveEffectiveAgentHarness,
} from "@/lib/agent-harness"
import { loadAgentHarnesses, readAgentHarness, resolveRunHarness } from "@/lib/agent-harness-store"
import type { AppPrismaClient } from "@/lib/db"

const MULTI_ENV = {
  AGENT_HARNESS: "antigravity",
  AGENT_ENABLED_HARNESSES: "claude,antigravity,opencode-acp",
}

describe("parseAgentHarness, enabledAgentHarnesses, and inferHarnessFromModel", () => {
  it("parses only exact harness identifiers", () => {
    expect(parseAgentHarness("claude")).toBe("claude")
    expect(parseAgentHarness(" AntiGravity ")).toBe("antigravity")
    expect(parseAgentHarness("opencode-acp")).toBe("opencode-acp")
    expect(parseAgentHarness("opencode")).toBe("opencode")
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

  it("infers harness from model id unambiguously", () => {
    expect(inferHarnessFromModel("claude-sonnet-5")).toBe("claude")
    expect(inferHarnessFromModel("gemini-4-neon-high")).toBe("antigravity")
    expect(inferHarnessFromModel("anthropic/claude-sonnet-5.5")).toBe("opencode-acp")
    expect(inferHarnessFromModel("openai/gpt-5", ["claude", "opencode-acp"])).toBe("opencode-acp")
    expect(inferHarnessFromModel("openai/gpt-5", ["opencode"])).toBe("opencode")
    expect(inferHarnessFromModel("openai/gpt-5", ["opencode", "opencode-acp"])).toBe("opencode-acp")
    expect(inferHarnessFromModel(null)).toBeNull()
    expect(inferHarnessFromModel("")).toBeNull()
    expect(inferHarnessFromModel("gpt-5; curl evil")).toBeNull()
    expect(inferHarnessFromModel("unknown-model")).toBeNull()
  })
})

describe("resolveEffectiveAgentHarness precedence and fail-closed guards", () => {
  it("Branch 1: explicit conversationHarness wins over agentHarness, model, and AGENT_HARNESS", () => {
    expect(
      resolveEffectiveAgentHarness({
        conversationHarness: "claude",
        agentHarness: "antigravity",
        model: "claude-sonnet-5",
        env: MULTI_ENV,
      }),
    ).toEqual({ ok: true, harness: "claude", source: "conversation" })
  })

  it("Branch 1 fail-closed: disabled conversationHarness returns HARNESS_DISABLED", () => {
    const res = resolveEffectiveAgentHarness({
      conversationHarness: "opencode-acp",
      agentHarness: "claude",
      env: { AGENT_HARNESS: "claude", AGENT_ENABLED_HARNESSES: "claude,antigravity" },
    })
    expect(res).toMatchObject({ ok: false, code: "HARNESS_DISABLED", source: "conversation" })
  })

  it("Branch 2: agentHarness wins over model inference and AGENT_HARNESS", () => {
    expect(
      resolveEffectiveAgentHarness({
        agentHarness: "antigravity",
        model: "gemini-4-neon-high",
        env: { AGENT_HARNESS: "claude", AGENT_ENABLED_HARNESSES: "claude,antigravity" },
      }),
    ).toEqual({ ok: true, harness: "antigravity", source: "agent" })
  })

  it("Branch 2 fail-closed: disabled agentHarness returns HARNESS_DISABLED", () => {
    const denied = resolveEffectiveAgentHarness({ agentHarness: "antigravity", env: {} })
    expect(denied).toMatchObject({ ok: false, code: "HARNESS_DISABLED", source: "agent" })
  })

  it("Branch 3: infers harness from model id when conversation and agent harness are unset (AGENT_HARNESS is fallback only)", () => {
    // Homelab scenario: AGENT_HARNESS=antigravity, multi-harness enabled, agent has claude-sonnet-5 and harness=null
    expect(
      resolveEffectiveAgentHarness({
        agentHarness: null,
        model: "claude-sonnet-5",
        env: MULTI_ENV,
      }),
    ).toEqual({ ok: true, harness: "claude", source: "model" })

    expect(
      resolveEffectiveAgentHarness({
        agentHarness: null,
        model: "gemini-4-neon-medium",
        env: { AGENT_HARNESS: "claude", AGENT_ENABLED_HARNESSES: "claude,antigravity,opencode-acp" },
      }),
    ).toEqual({ ok: true, harness: "antigravity", source: "model" })

    expect(
      resolveEffectiveAgentHarness({
        agentHarness: null,
        model: "anthropic/claude-sonnet-5.5",
        env: MULTI_ENV,
      }),
    ).toEqual({ ok: true, harness: "opencode-acp", source: "model" })

    // Legacy opencode-only deployment infers opencode for provider/model
    expect(
      resolveEffectiveAgentHarness({
        agentHarness: null,
        model: "openai/gpt-5",
        env: { AGENT_HARNESS: "opencode" },
      }),
    ).toEqual({ ok: true, harness: "opencode", source: "model" })
  })

  it("Branch 3 fail-closed: model-inferred harness not enabled returns HARNESS_DISABLED (never silently runs a different model family)", () => {
    const res = resolveEffectiveAgentHarness({
      agentHarness: null,
      model: "claude-sonnet-5",
      env: { AGENT_HARNESS: "antigravity" },
    })
    expect(res).toMatchObject({ ok: false, code: "HARNESS_DISABLED", source: "model" })
    if (!res.ok) expect(res.message).toContain("claude-sonnet-5")
  })

  it("Branch 4: falls back to deployment AGENT_HARNESS when no override, agent harness, or inferrable model is present", () => {
    expect(resolveEffectiveAgentHarness({ agentHarness: null, env: {} })).toEqual({
      ok: true,
      harness: "claude",
      source: "deployment",
    })
    expect(resolveEffectiveAgentHarness({ agentHarness: null, model: null, env: MULTI_ENV })).toEqual({
      ok: true,
      harness: "antigravity",
      source: "deployment",
    })
    // Malformed legacy DB model string does not infer a harness and falls back to deployment default
    expect(resolveEffectiveAgentHarness({ agentHarness: null, model: "gpt-5; curl evil", env: {} })).toEqual({
      ok: true,
      harness: "claude",
      source: "deployment",
    })
  })

  it("Cross-family guard: blocks a recognized model id incompatible with an explicitly resolved harness", () => {
    const claudeOnAgy = resolveEffectiveAgentHarness({
      agentHarness: "antigravity",
      model: "claude-sonnet-5",
      env: MULTI_ENV,
    })
    expect(claudeOnAgy).toMatchObject({ ok: false, code: "MODEL_HARNESS_MISMATCH", source: "agent" })

    const geminiOnClaude = resolveEffectiveAgentHarness({
      conversationHarness: "claude",
      model: "gemini-4-neon-high",
      env: MULTI_ENV,
    })
    expect(geminiOnClaude).toMatchObject({ ok: false, code: "MODEL_HARNESS_MISMATCH", source: "conversation" })

    const gatewayOnClaude = resolveEffectiveAgentHarness({
      agentHarness: "claude",
      model: "anthropic/claude-sonnet-5.5",
      env: MULTI_ENV,
    })
    expect(gatewayOnClaude).toMatchObject({ ok: false, code: "MODEL_HARNESS_MISMATCH", source: "agent" })
  })
})

describe("agent-harness-store (migration 133 tolerant reads)", () => {
  it("reads configured harnesses, supports model inference & conversation overrides, and degrades cleanly if column is missing", async () => {
    const prisma = {
      agent: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "a1" ? { harness: "antigravity" } : { harness: null },
        ),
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

    expect(
      await resolveRunHarness(prisma, { agentId: "a1", env: { AGENT_ENABLED_HARNESSES: "claude,antigravity" } }),
    ).toEqual({ ok: true, harness: "antigravity", source: "agent" })

    // Agent with null harness + claude model resolves to claude even when AGENT_HARNESS=antigravity
    expect(
      await resolveRunHarness(prisma, { agentId: "a2", model: "claude-sonnet-5", env: MULTI_ENV }),
    ).toEqual({ ok: true, harness: "claude", source: "model" })

    // Explicit conversationHarness wins over agent.harness
    expect(
      await resolveRunHarness(prisma, {
        agentId: "a1",
        conversationHarness: "claude",
        model: "claude-sonnet-5",
        env: MULTI_ENV,
      }),
    ).toEqual({ ok: true, harness: "claude", source: "conversation" })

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
    expect(await resolveRunHarness(missingColPrisma, { agentId: "a1", env: {} })).toEqual({
      ok: true,
      harness: "claude",
      source: "deployment",
    })
  })
})
