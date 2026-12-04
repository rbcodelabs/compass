import { describe, expect, it } from "vitest"
import {
  agentModelForHarness,
  gatewayApiKeyFromEnv,
  isAcpHarness,
  resolveGatewayCredential,
  opencodeModel,
  OPENCODE_PINNED_VERSION,
  resolveAgentHarness,
} from "@/lib/agent-harness"
import { agentRunCredentialSource } from "@/lib/agent-credential-source"
import { spendCapApplies } from "@/lib/agent-limits"
import { SANDBOX_DEPENDENCIES, sandboxPackageJson } from "@/lib/agent-sandbox"
import { OPENCODE_VERSION } from "../scripts/agent/opencode-adapter"

describe("resolveAgentHarness", () => {
  it("defaults to claude", () => {
    expect(resolveAgentHarness(undefined)).toBe("claude")
    expect(resolveAgentHarness(null)).toBe("claude")
    expect(resolveAgentHarness("")).toBe("claude")
  })

  it("selects recognized harnesses only for exact values (case and whitespace tolerant)", () => {
    expect(resolveAgentHarness("opencode")).toBe("opencode")
    expect(resolveAgentHarness(" OpenCode\n")).toBe("opencode")
    expect(resolveAgentHarness("antigravity")).toBe("antigravity")
    expect(resolveAgentHarness(" AntiGravity ")).toBe("antigravity")
    expect(resolveAgentHarness("opencode-acp")).toBe("opencode-acp")
    expect(isAcpHarness("antigravity")).toBe(true)
    expect(isAcpHarness("opencode-acp")).toBe(true)
    expect(isAcpHarness("claude")).toBe(false)
    expect(isAcpHarness("opencode")).toBe(false)
  })

  it("treats typos and unknown values as claude rather than moving traffic to an experimental harness", () => {
    expect(resolveAgentHarness("opencod")).toBe("claude")
    expect(resolveAgentHarness("antigrav")).toBe("claude")
    expect(resolveAgentHarness("true")).toBe("claude")
    expect(resolveAgentHarness("claude")).toBe("claude")
  })

  it("validates models per harness with disjoint family patterns and maps ACP subscription credential sources", () => {
    expect(agentModelForHarness("gemini-4-neon-high", "antigravity")).toBe("gemini-4-neon-high")
    expect(agentModelForHarness("claude-sonnet-5", "antigravity")).toBeNull()
    expect(agentModelForHarness("anthropic/claude-sonnet-5.5", "antigravity")).toBeNull()
    expect(agentModelForHarness("gemini-4-neon-high", "claude")).toBeNull()
    expect(agentModelForHarness("claude-sonnet-5", "claude")).toBe("claude-sonnet-5")
    expect(agentModelForHarness("anthropic/claude-sonnet-5.5", "opencode-acp")).toBe("anthropic/claude-sonnet-5.5")
    expect(agentModelForHarness("gemini-4-neon-high", "opencode-acp")).toBeNull()
    expect(agentModelForHarness("claude-sonnet-5", "opencode-acp")).toBeNull()
    expect(agentRunCredentialSource({ harness: "antigravity", model: undefined })).toBe("acp-subscription")
    expect(agentRunCredentialSource({ harness: "opencode-acp", model: undefined, acpUsesSubscription: true })).toBe("acp-subscription")
    expect(agentRunCredentialSource({ harness: "opencode-acp", model: undefined, acpUsesSubscription: false })).toBe("gateway")
    expect(spendCapApplies("api-key-only", "acp-subscription")).toBe(false)
    expect(spendCapApplies("api-key-only", "gateway")).toBe(true)
  })
})

describe("opencode in the golden snapshot", () => {
  it("pins the same exact version in the adapter and in both snapshot packages", () => {
    expect(OPENCODE_PINNED_VERSION).toBe(OPENCODE_VERSION)
    expect(OPENCODE_PINNED_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(SANDBOX_DEPENDENCIES["opencode-ai"]).toBe(OPENCODE_PINNED_VERSION)
    expect(SANDBOX_DEPENDENCIES["@opencode-ai/sdk"]).toBe(OPENCODE_PINNED_VERSION)
  })

  it("is installed by the snapshot build's package.json, so the fingerprint covers it", () => {
    const pkg = JSON.parse(sandboxPackageJson())
    expect(pkg.dependencies["opencode-ai"]).toBe(OPENCODE_PINNED_VERSION)
    expect(pkg.dependencies["@opencode-ai/sdk"]).toBe(OPENCODE_PINNED_VERSION)
  })
})

describe("credentials and model", () => {
  it("reads only AI_GATEWAY_API_KEY, trimmed, and ignores blank values and the OIDC token", () => {
    expect(gatewayApiKeyFromEnv({ AI_GATEWAY_API_KEY: " vck_x \n" })).toBe("vck_x")
    expect(gatewayApiKeyFromEnv({ AI_GATEWAY_API_KEY: "   " })).toBeUndefined()
    expect(gatewayApiKeyFromEnv({ VERCEL_OIDC_TOKEN: "oidc" })).toBeUndefined()
  })

  it("defaults the model and honors an override", () => {
    expect(opencodeModel(undefined)).toBe("anthropic/claude-sonnet-5.5")
    expect(opencodeModel("openai/gpt-5")).toBe("openai/gpt-5")
  })
})

describe("resolveGatewayCredential", () => {
  it("prefers an explicit key", async () => {
    expect(await resolveGatewayCredential({ AI_GATEWAY_API_KEY: "k" }, async () => "oidc")).toBe("k")
  })
  it("falls back to the deployment OIDC token", async () => {
    expect(await resolveGatewayCredential({}, async () => " oidc ")).toBe("oidc")
  })
  it("returns undefined when OIDC is unavailable", async () => {
    expect(await resolveGatewayCredential({}, async () => { throw new Error("no oidc") })).toBeUndefined()
  })
})
