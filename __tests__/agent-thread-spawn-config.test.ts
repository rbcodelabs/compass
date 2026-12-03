/**
 * lib/agent-thread-spawn-config.ts: the flag defaults OFF, an empty allowlist allows nobody, and no env value can loosen a cap past its
 * ceiling. Table-driven over hostile and malformed values, because this is the module an operator's typo has to fail safe in.
 */
import { describe, it, expect } from "vitest"
import {
  SPAWN_BOUNDS,
  agentIsAllowlisted,
  parseAgentIdAllowlist,
  resolveSpawnConfig,
  spawnEnabled,
} from "@/lib/agent-thread-spawn-config"

const A = "33333333-3333-4333-8333-333333333333"
const B = "44444444-4444-4444-8444-444444444444"

describe("the feature flag", () => {
  it.each([undefined, "", " ", "0", "false", "off", "no", "yes", "enabled", "2", "TRUEE"])("is OFF for %j", (value) => {
    expect(spawnEnabled({ AGENT_THREAD_SPAWN_ENABLED: value })).toBe(false)
  })
  it.each(["1", "true", "TRUE", " true "])("is ON only for %j", (value) => {
    expect(spawnEnabled({ AGENT_THREAD_SPAWN_ENABLED: value })).toBe(true)
  })
  it("is OFF with an empty environment (the default)", () => {
    expect(resolveSpawnConfig({}).enabled).toBe(false)
  })
})

describe("the allowlist", () => {
  it("is empty (allows nobody) when unset, blank or all garbage, even with the flag on", () => {
    for (const raw of [undefined, "", "   ", "not-a-uuid", "*", "all", "33333333", `${A}x`]) {
      const config = resolveSpawnConfig({ AGENT_THREAD_SPAWN_ENABLED: "1", AGENT_THREAD_SPAWN_AGENT_IDS: raw })
      expect(config.allowedAgentIds.size, String(raw)).toBe(0)
      expect(agentIsAllowlisted(config, A)).toBe(false)
    }
  })
  it("parses comma, space and newline separated ids case-insensitively and drops anything else", () => {
    const set = parseAgentIdAllowlist(`${A.toUpperCase()}, ${B}\n junk ,`)
    expect([...set].sort()).toEqual([A, B])
  })
  it("matches exact ids only, never by prefix or substring", () => {
    const config = resolveSpawnConfig({ AGENT_THREAD_SPAWN_AGENT_IDS: A })
    expect(agentIsAllowlisted(config, A)).toBe(true)
    expect(agentIsAllowlisted(config, A.toUpperCase())).toBe(true)
    expect(agentIsAllowlisted(config, B)).toBe(false)
    expect(agentIsAllowlisted(config, A.slice(0, 8))).toBe(false)
    expect(agentIsAllowlisted(config, null)).toBe(false)
    expect(agentIsAllowlisted(config, undefined)).toBe(false)
    expect(agentIsAllowlisted(config, "")).toBe(false)
  })
})

describe("the caps", () => {
  it("defaults: started threads cannot start threads, 3 per run, 5 per tree, 20 per day, 80% of the daily allowance", () => {
    expect(resolveSpawnConfig({})).toMatchObject({ maxDepth: 1, maxPerRun: 3, maxPerTree: 5, maxPerDay: 20, usageFraction: 0.8 })
  })
  it.each([undefined, "", "abc", "0", "-3", "1.5", "NaN", "Infinity"])("falls back to the default for %j", (value) => {
    const config = resolveSpawnConfig({
      AGENT_THREAD_SPAWN_MAX_DEPTH: value,
      AGENT_THREAD_SPAWN_MAX_PER_RUN: value,
      AGENT_THREAD_SPAWN_MAX_PER_TREE: value,
      AGENT_THREAD_SPAWN_MAX_PER_DAY: value,
    })
    expect([config.maxDepth, config.maxPerRun, config.maxPerTree, config.maxPerDay]).toEqual([1, 3, 5, 20])
  })
  it("clamps a value above the ceiling DOWN to the ceiling, never above", () => {
    const config = resolveSpawnConfig({
      AGENT_THREAD_SPAWN_MAX_DEPTH: "99",
      AGENT_THREAD_SPAWN_MAX_PER_RUN: "1000000",
      AGENT_THREAD_SPAWN_MAX_PER_TREE: "1000000",
      AGENT_THREAD_SPAWN_MAX_PER_DAY: "1000000",
    })
    expect(config).toMatchObject({
      maxDepth: SPAWN_BOUNDS.maxDepth.ceiling,
      maxPerRun: SPAWN_BOUNDS.perRun.ceiling,
      maxPerTree: SPAWN_BOUNDS.perTree.ceiling,
      maxPerDay: SPAWN_BOUNDS.perDay.ceiling,
    })
  })
  it("lets an operator explicitly allow grandchildren (depth 2) but never more than the ceiling", () => {
    expect(resolveSpawnConfig({ AGENT_THREAD_SPAWN_MAX_DEPTH: "2" }).maxDepth).toBe(2)
    expect(SPAWN_BOUNDS.maxDepth.ceiling).toBe(3)
  })
  it("keeps the usage fraction inside [0.1, 1]: 0, negative and NaN fall back, above 1 clamps to 1, tiny clamps to the floor", () => {
    const f = (v: string) => resolveSpawnConfig({ AGENT_THREAD_SPAWN_USAGE_FRACTION: v }).usageFraction
    expect([f("0"), f("-1"), f("abc"), f("")]).toEqual([0.8, 0.8, 0.8, 0.8])
    expect(f("5")).toBe(1)
    expect(f("0.01")).toBe(0.1)
    expect(f("0.5")).toBe(0.5)
  })
})
