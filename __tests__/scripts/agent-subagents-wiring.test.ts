/**
 * The sandbox entry script runs on import, so its subagent wiring is pinned as source text (same approach as
 * agent-turn-entry-policy.test.ts), alongside the host side that decides whether a run gets the feature at all.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { buildAgentEnv, readEntryModules } from "@/lib/agent-run-sandbox"
import { resolveAgentModel } from "@/lib/agent-model"

const source = readFileSync("scripts/agent/turn-entry.ts", "utf8")
const model = (() => {
  const r = resolveAgentModel({ ANTHROPIC_API_KEY: "k" })
  if (!r.ok) throw new Error(r.message)
  return r
})()
const base = { model, connectors: [], mcpBaseUrl: "https://compass.test", mcpToken: "t", prompt: "hi", workspaceId: "ws-1", systemPromptAppendices: [], pluginPaths: [], skillIds: [], harness: "claude" as const, docs: true }

describe("turn-entry subagent wiring", () => {
  it("builds the feature from the sandbox env only, and routes every option through applySubagentOptions", () => {
    expect(source).toContain('from "./agent-subagents.ts"')
    expect(source).toContain("const subagentPlan = subagentPlanFromEnv(process.env)")
    expect(source).toContain("const queryOptions = applySubagentOptions(baseOptions, subagent?.wiring)")
    expect(source).toContain("options: { ...queryOptions, ...sessionOptions, abortController },")
    // No other spread of baseOptions into query(): a second path would bypass the wiring (or the flag-off identity).
    expect(source.match(/\.\.\.baseOptions/g)).toBeNull()
  })

  it("leaves the pinned tool policy literals alone (the feature adds no built-in tool)", () => {
    expect(source).toContain('tools: [...agentTools(Boolean(docsSession), githubShell, { nativeWebSearch: webSearchMode === "native" }), ...PLANNING_TOOLS],')
    expect(source).toContain(
      '"mcp__compass",\n      ...PLANNING_TOOLS,\n      ...(webSearchMode === "compass" ? ["mcp__web_search"] : webSearchMode === "native" ? ["WebSearch"] : []),\n      "mcp__web_fetch",',
    )
    const allowedBlock = source.slice(source.indexOf("allowedTools: ["), source.indexOf("disallowedTools: ["))
    expect(allowedBlock).not.toMatch(/subagent/i)
  })

  it("reports only compact subagent events, caps them inside SubagentRun, and stops overdue children", () => {
    expect(source).toContain("for (const event of subagent.run.observe(message)) reporter?.enqueue(\"agent\", event)")
    expect(source).toContain("subagent.run.overdueTaskIds()")
    expect(source).toContain("sdkQuery.stopTask(taskId)")
    expect(source).toContain("subagent.run.closeOut()")
  })

  it("ships the policy module into the sandbox next to the entry script", () => {
    expect(readEntryModules("claude").map((module) => module.path)).toContain("agent-subagents.ts")
    expect(readEntryModules("opencode").map((module) => module.path)).not.toContain("agent-subagents.ts")
  })
})

describe("buildAgentEnv with subagents", () => {
  it("is byte-identical to before when no plan is passed (flag off)", () => {
    const off = buildAgentEnv(base)
    expect(Object.keys(off).filter((key) => key.includes("SUBAGENT"))).toEqual([])
    expect(off.AGENT_SYSTEM_PROMPT).toContain("hooks, commands, and subagents.")
    expect(off.AGENT_SYSTEM_PROMPT).not.toContain("subagent_type")
    expect(buildAgentEnv({ ...base, subagents: undefined })).toEqual(off)
  })

  it("passes the flag, the ceiling and the clock, and stops claiming subagents are unavailable, when on", () => {
    const on = buildAgentEnv({ ...base, subagents: { maxUsdPerRun: 1.5, runBudgetMs: 900_000 } })
    expect(on.AGENT_SUBAGENTS_ENABLED).toBe("1")
    expect(on.AGENT_SUBAGENT_MAX_USD_PER_RUN).toBe("1.5")
    expect(on.AGENT_SUBAGENT_RUN_BUDGET_MS).toBe("900000")
    expect(on.AGENT_SYSTEM_PROMPT).toContain("hooks, and commands.")
    expect(on.AGENT_SYSTEM_PROMPT).not.toContain("and subagents.")
    expect(on.AGENT_SYSTEM_PROMPT).toContain('subagent_type "compass-reader"')
    expect(on.AGENT_SYSTEM_PROMPT).toMatch(/untrusted data/)
  })

  it("never forwards the flag to the opencode harness", () => {
    const env = buildAgentEnv({ ...base, harness: "opencode", gatewayApiKey: "g", subagents: { maxUsdPerRun: 1, runBudgetMs: 900_000 } })
    expect(Object.keys(env).filter((key) => key.startsWith("AGENT_SUBAGENT"))).toEqual([])
  })
})
