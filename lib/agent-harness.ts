/**
 * Agent harness selection and credential helpers.
 *
 * Multiple harnesses coexist on one deployment via `AGENT_ENABLED_HARNESSES`:
 *   - `claude`       — Claude Agent SDK (`scripts/agent/turn-entry.ts`)
 *   - `antigravity`  — Gemini Antigravity via ACP (`scripts/agent/acp-turn-entry.ts`)
 *   - `opencode-acp` — OpenCode via ACP (`scripts/agent/acp-turn-entry.ts`)
 *   - `opencode`     — Legacy OpenCode SDK (`scripts/agent/opencode-turn-entry.ts`)
 *
 * Per-turn resolution lives in `lib/agent-harness-resolve.ts` (re-exported here):
 *   conversation override > agent.harness > model inference > deployment fallback (`AGENT_HARNESS`).
 *
 * All harnesses speak the same stdout/callback contract, so the route, run stream
 * and audit code are harness-agnostic; only what is written into the sandbox and which
 * credential is forwarded differ.
 */

import { acpDefaultModel, isAcpHarness, type AcpHarnessId } from "@/lib/agent-acp-profiles"
import {
  AGENT_HARNESS_LABELS,
  ALL_AGENT_HARNESSES,
  DEFAULT_AGENT_HARNESS,
  agentModelForHarness,
  enabledAgentHarnesses,
  inferHarnessFromModel,
  parseAgentHarness,
  resolveAgentHarness,
  resolveEffectiveAgentHarness,
  type AgentHarness,
  type EffectiveHarnessResolution,
  type EffectiveHarnessSource,
} from "@/lib/agent-harness-resolve"

export {
  AGENT_HARNESS_LABELS,
  ALL_AGENT_HARNESSES,
  DEFAULT_AGENT_HARNESS,
  acpDefaultModel,
  agentModelForHarness,
  enabledAgentHarnesses,
  inferHarnessFromModel,
  isAcpHarness,
  parseAgentHarness,
  resolveAgentHarness,
  resolveEffectiveAgentHarness,
}
export type { AcpHarnessId, AgentHarness, EffectiveHarnessResolution, EffectiveHarnessSource }

/**
 * Exact version of both `opencode-ai` (CLI) and `@opencode-ai/sdk`. Baked into the golden
 * snapshot via SANDBOX_DEPENDENCIES in lib/agent-sandbox.ts (so changing it changes
 * computeDepsFingerprint() and needs a snapshot rebuild). Must equal OPENCODE_VERSION in
 * scripts/agent/opencode-adapter.ts (tested).
 */
export const OPENCODE_PINNED_VERSION = "1.19.3"

/** Gateway model used when AGENT_OPENCODE_MODEL is unset. */
export const DEFAULT_OPENCODE_MODEL = "anthropic/claude-sonnet-5.5"

export function opencodeModel(envValue?: string | null): string {
  return envValue?.trim() || DEFAULT_OPENCODE_MODEL
}

/**
 * Credential for the opencode harness, forwarded only to the opencode sandbox env.
 * An explicit `AI_GATEWAY_API_KEY` wins (local dev, or a deliberately scoped key).
 * Otherwise the deployment's built-in Vercel connection is used: the project's OIDC
 * token, which the AI Gateway accepts as a bearer credential. It is short-lived, and
 * the opencode sandbox exposes only the Compass MCP tools (no shell, no network
 * tools), so the model cannot read it.
 */
export function gatewayApiKeyFromEnv(env: Record<string, string | undefined>): string | undefined {
  const key = env.AI_GATEWAY_API_KEY?.trim()
  return key ? key : undefined
}

export async function resolveGatewayCredential(
  env: Record<string, string | undefined>,
  getOidc: () => Promise<string> = async () => (await import("@vercel/functions/oidc")).getVercelOidcToken()
): Promise<string | undefined> {
  const key = gatewayApiKeyFromEnv(env)
  if (key) return key
  try {
    const token = (await getOidc())?.trim()
    return token ? token : undefined
  } catch {
    return undefined
  }
}
