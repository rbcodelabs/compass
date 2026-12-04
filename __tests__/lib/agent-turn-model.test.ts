import { describe, expect, it } from "vitest"
import { agentOwnModel, deploymentDefaultModel, effectiveTurnModel, modelChoiceSupported, parseRequestedTurnModel, selectableTurnModels, selectableTurnModelsForEnabledHarnesses } from "@/lib/agent-turn-model"

const EXTRA = { COMPASS_CLOUD_AGENT_MODELS: "claude-opus-9,openai/gpt-9" }

describe("selectableTurnModels", () => {
  it("offers only the allowed models the harness can serve", () => {
    expect(selectableTurnModels("claude", EXTRA).map((m) => m.value)).toEqual(["claude-sonnet-5", "claude-opus-9"])
    expect(selectableTurnModels("opencode", EXTRA).map((m) => m.value)).toEqual(["anthropic/claude-sonnet-5.5", "openai/gpt-9"])
  })
  it("offers nothing on Bedrock or an unusable provider, where Anthropic-API names are invalid", () => {
    expect(selectableTurnModels("claude", { ...EXTRA, AGENT_MODEL_PROVIDER: "bedrock" })).toEqual([])
    expect(selectableTurnModels("claude", { AGENT_MODEL_PROVIDER: "vertex" })).toEqual([])
    expect(modelChoiceSupported("opencode", { AGENT_MODEL_PROVIDER: "bedrock" })).toBe(true)
  })
  it("unions selectable models across all enabled harnesses without duplicates", () => {
    const values = selectableTurnModelsForEnabledHarnesses({
      AGENT_HARNESS: "antigravity",
      AGENT_ENABLED_HARNESSES: "claude,antigravity,opencode-acp",
    }).map((m) => m.value)
    expect(values).toContain("claude-sonnet-5")
    expect(values).toContain("gemini-4-neon-high")
    expect(values).toContain("anthropic/claude-sonnet-5.5")
    expect(new Set(values).size).toBe(values.length)
  })
  it("supports claude-* model choice on claude-subscription when CLAUDE_CODE_OAUTH_TOKEN is present, and omits it when missing or disabled", () => {
    const subWithToken = {
      ...EXTRA,
      AGENT_HARNESS: "antigravity",
      AGENT_ENABLED_HARNESSES: "claude,antigravity,opencode-acp",
      AGENT_MODEL_PROVIDER: "claude-subscription",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test",
    }
    expect(modelChoiceSupported("claude", subWithToken)).toBe(true)
    expect(selectableTurnModels("claude", subWithToken).map((m) => m.value)).toEqual(["claude-sonnet-5", "claude-opus-9"])
    expect(selectableTurnModelsForEnabledHarnesses(subWithToken).map((m) => m.value)).toEqual(
      expect.arrayContaining(["claude-sonnet-5", "claude-opus-9", "gemini-4-neon-high", "anthropic/claude-sonnet-5.5"]),
    )
    expect(parseRequestedTurnModel("claude-sonnet-5", "claude", subWithToken)).toEqual({ ok: true, model: "claude-sonnet-5" })
    expect(agentOwnModel("claude-opus-9", "claude", subWithToken)).toBe("claude-opus-9")

    // Missing or blank credential on claude-subscription fails closed for model choice
    for (const token of [undefined, "", "   "]) {
      const noCred = {
        ...EXTRA,
        AGENT_HARNESS: "antigravity",
        AGENT_ENABLED_HARNESSES: "claude,antigravity",
        AGENT_MODEL_PROVIDER: "claude-subscription",
        CLAUDE_CODE_OAUTH_TOKEN: token,
      }
      expect(modelChoiceSupported("claude", noCred)).toBe(false)
      expect(selectableTurnModels("claude", noCred)).toEqual([])
      expect(selectableTurnModelsForEnabledHarnesses(noCred).map((m) => m.value)).not.toContain("claude-sonnet-5")
      expect(selectableTurnModelsForEnabledHarnesses(noCred).map((m) => m.value)).toContain("gemini-4-neon-high")
      expect(parseRequestedTurnModel("claude-sonnet-5", "claude", noCred)).toMatchObject({ ok: false, code: "MODEL_CHOICE_UNAVAILABLE" })
    }

    // Claude harness disabled omits claude-* even when claude-subscription has a valid token
    const claudeDisabled = {
      ...EXTRA,
      AGENT_HARNESS: "antigravity",
      AGENT_ENABLED_HARNESSES: "antigravity",
      AGENT_MODEL_PROVIDER: "claude-subscription",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test",
    }
    expect(selectableTurnModelsForEnabledHarnesses(claudeDisabled).map((m) => m.value)).not.toContain("claude-sonnet-5")
    expect(selectableTurnModelsForEnabledHarnesses(claudeDisabled).map((m) => m.value)).toContain("gemini-4-neon-high")
  })
})

describe("parseRequestedTurnModel", () => {
  it("treats absent, null and blank as no pick", () => {
    for (const v of [undefined, null, "", "   "]) expect(parseRequestedTurnModel(v, "claude", {})).toEqual({ ok: true, model: null })
  })
  it("accepts an offered id, trimmed", () => {
    expect(parseRequestedTurnModel(" claude-opus-9 ", "claude", EXTRA)).toEqual({ ok: true, model: "claude-opus-9" })
  })
  it("refuses unknown, unservable and non-string values with INVALID_MODEL", () => {
    for (const v of ["claude-made-up", "openai/gpt-9", "claude-sonnet-5; rm -rf /", 7, {}, ["claude-sonnet-5"]]) {
      expect(parseRequestedTurnModel(v, "claude", EXTRA)).toMatchObject({ ok: false, code: "INVALID_MODEL" })
    }
  })
  it("refuses any pick on Bedrock with a distinct code", () => {
    expect(parseRequestedTurnModel("claude-sonnet-5", "claude", { AGENT_MODEL_PROVIDER: "bedrock" })).toMatchObject({ ok: false, code: "MODEL_CHOICE_UNAVAILABLE" })
  })
})

describe("effectiveTurnModel precedence", () => {
  it("explicit > agent > deployment default", () => {
    expect(effectiveTurnModel({ explicit: "claude-opus-9", agentModel: "claude-haiku-9", harness: "claude", env: {} })).toBe("claude-opus-9")
    expect(effectiveTurnModel({ explicit: null, agentModel: "claude-haiku-9", harness: "claude", env: {} })).toBe("claude-haiku-9")
    expect(effectiveTurnModel({ explicit: null, agentModel: null, harness: "claude", env: {} })).toBe("claude-sonnet-5")
    expect(effectiveTurnModel({ explicit: null, agentModel: null, harness: "claude", env: { AGENT_MODEL_ID: "claude-opus-9" } })).toBe("claude-opus-9")
  })
  it("ignores an agent model the harness cannot serve", () => {
    expect(effectiveTurnModel({ explicit: null, agentModel: "openai/gpt-9", harness: "claude", env: {} })).toBe("claude-sonnet-5")
    expect(effectiveTurnModel({ explicit: null, agentModel: "claude-opus-9", harness: "opencode", env: {} })).toBe("anthropic/claude-sonnet-5.5")
  })
  it("on Bedrock the agent's model is ignored and the profile id is the answer", () => {
    const env = { AGENT_MODEL_PROVIDER: "bedrock" }
    expect(agentOwnModel("claude-opus-9", "claude", env)).toBeNull()
    expect(effectiveTurnModel({ explicit: null, agentModel: "claude-opus-9", harness: "claude", env })).toBe("global.anthropic.claude-sonnet-5-5")
    expect(deploymentDefaultModel("claude", env)).toBe("global.anthropic.claude-sonnet-5-5")
  })
})

describe("parseRequestedTurnModel: hostile and odd input", () => {
  const env = { COMPASS_CLOUD_AGENT_MODELS: "claude-opus-9" }
  it.each([
    ["case variants", "CLAUDE-SONNET-5"],
    ["mixed case", "Claude-Sonnet-5"],
    ["a unicode lookalike (Cyrillic с)", "сlaude-sonnet-5"],
    ["a fullwidth lookalike", "ｃｌａｕｄｅ-sonnet-5"],
    ["a zero-width character inside", "claude-sonnet​-5"],
    ["__proto__", "__proto__"],
    ["constructor", "constructor"],
    ["toString", "toString"],
  ])("refuses %s", (_label, value) => {
    expect(parseRequestedTurnModel(value, "claude", env)).toMatchObject({ ok: false, code: "INVALID_MODEL" })
  })

  it("caps how much of a huge value the error echoes", () => {
    const result = parseRequestedTurnModel("x".repeat(10_000), "claude", env)
    expect(result).toMatchObject({ ok: false, code: "INVALID_MODEL" })
    if (!result.ok) expect(result.message.length).toBeLessThan(120)
  })

  it("trims surrounding whitespace, including tabs and newlines", () => {
    expect(parseRequestedTurnModel("\t claude-opus-9\n", "claude", env)).toEqual({ ok: true, model: "claude-opus-9" })
  })
})

describe("effectiveTurnModel with a null-ish agent model", () => {
  it.each([null, undefined, "", "   "])("an agent model of %j never hides an explicit pick or the default", (agentModel) => {
    expect(effectiveTurnModel({ explicit: "claude-opus-9", agentModel, harness: "claude", env: {} })).toBe("claude-opus-9")
    expect(effectiveTurnModel({ explicit: null, agentModel, harness: "claude", env: {} })).toBe("claude-sonnet-5")
  })
})
