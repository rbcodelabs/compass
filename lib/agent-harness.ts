/**
 * Agent harness selection (EXPERIMENTAL).
 *
 * The in-app agent defaults to the Claude Agent SDK (`scripts/agent/turn-entry.ts`).
 * `AGENT_HARNESS=opencode` switches a deployment to the opencode harness
 * (`scripts/agent/opencode-turn-entry.ts`) running a Vercel AI Gateway model. It is
 * default-off and unreviewed by the architecture process: the opencode ADR in Compass
 * Docs is still pending approval, so nothing here may be treated as a committed
 * direction.
 *
 * Both harnesses speak the same stdout/callback contract, so the route, run stream
 * and audit code are harness-agnostic; only what is written into the sandbox, which
 * credential is forwarded differ. Those differences are
 * collected here.
 *
 * SEAM — per-workspace selection: `resolveAgentHarness` takes the deployment value
 * only. A workspace-level setting would be passed alongside it (and could only select
 * opencode when the deployment flag allows it); that needs a Workspace column plus a
 * settings UI, so it is deliberately not built in this slice.
 */

import { ACP_HARNESS_PROFILES, acpDefaultModel, isAcpHarness, type AcpHarnessId } from "@/lib/agent-acp-profiles"

export type AgentHarness = "claude" | "opencode" | AcpHarnessId

export const ALL_AGENT_HARNESSES: readonly AgentHarness[] = ["claude", "opencode", "antigravity", "opencode-acp"]

export const AGENT_HARNESS_LABELS: Readonly<Record<AgentHarness, string>> = {
  claude: "Claude (Agent SDK)",
  opencode: "OpenCode (AI Gateway)",
  antigravity: "Gemini Antigravity (ACP)",
  "opencode-acp": "OpenCode (ACP)",
}

export const DEFAULT_AGENT_HARNESS: AgentHarness = "claude"

export { isAcpHarness, acpDefaultModel }
export type { AcpHarnessId }

/** Strict parser for stored or user-submitted harness values. Unknown/blank values return null. */
export function parseAgentHarness(value: unknown): AgentHarness | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().toLowerCase()
  if (normalized === "claude" || normalized === "opencode" || normalized === "antigravity" || normalized === "opencode-acp") {
    return normalized
  }
  return null
}

/**
 * Harnesses allowed on this deployment. Always includes the deployment default (`AGENT_HARNESS`).
 * Additional harnesses are opted in via comma-separated `AGENT_ENABLED_HARNESSES` (e.g. `claude,antigravity,opencode-acp`).
 * Unset/blank `AGENT_ENABLED_HARNESSES` returns only the deployment default, so existing deployments see no harness picker.
 */
export function enabledAgentHarnesses(env: Record<string, string | undefined> = process.env): AgentHarness[] {
  const defaultHarness = resolveAgentHarness(env.AGENT_HARNESS)
  const out: AgentHarness[] = [defaultHarness]
  const raw = env.AGENT_ENABLED_HARNESSES ?? ""
  for (const part of raw.split(",")) {
    const parsed = parseAgentHarness(part)
    if (parsed && !out.includes(parsed)) out.push(parsed)
  }
  return out
}

export type EffectiveHarnessResolution =
  | { ok: true; harness: AgentHarness }
  | { ok: false; code: "HARNESS_DISABLED"; message: string }

/**
 * Resolves the effective harness for a run. Fails closed when an agent asks for a harness that is
 * not enabled on this deployment (never silently downgrades to Claude).
 */
export function resolveEffectiveAgentHarness(input: {
  agentHarness?: AgentHarness | null
  env?: Record<string, string | undefined>
}): EffectiveHarnessResolution {
  const env = input.env ?? process.env
  const deploymentHarness = resolveAgentHarness(env.AGENT_HARNESS)
  if (!input.agentHarness) return { ok: true, harness: deploymentHarness }
  const allowed = enabledAgentHarnesses(env)
  if (!allowed.includes(input.agentHarness)) {
    return {
      ok: false,
      code: "HARNESS_DISABLED",
      message: `This agent is configured to run on the "${input.agentHarness}" harness, which is not enabled on this deployment.`,
    }
  }
  return { ok: true, harness: input.agentHarness }
}

/**
 * Exact version of both `opencode-ai` (CLI) and `@opencode-ai/sdk`. Baked into the golden
 * snapshot via SANDBOX_DEPENDENCIES in lib/agent-sandbox.ts (so changing it changes
 * computeDepsFingerprint() and needs a snapshot rebuild). Must equal OPENCODE_VERSION in
 * scripts/agent/opencode-adapter.ts (tested).
 */
export const OPENCODE_PINNED_VERSION = "1.19.3"

/** Gateway model used when AGENT_OPENCODE_MODEL is unset. */
export const DEFAULT_OPENCODE_MODEL = "anthropic/claude-sonnet-5.5"

/**
 * Anything other than a recognized non-Claude harness id is Claude: a typo in a deployment
 * variable must not silently move production traffic onto an experimental harness.
 */
export function resolveAgentHarness(deploymentValue?: string | null): AgentHarness {
  const normalized = deploymentValue?.trim().toLowerCase()
  if (normalized === "opencode") return "opencode"
  if (normalized === "antigravity") return "antigravity"
  if (normalized === "opencode-acp") return "opencode-acp"
  return DEFAULT_AGENT_HARNESS
}

/**
 * The model an agent row asks for, or null to use the deployment default. The value is free text written by whoever
 * manages the agent, so it is checked against the shape the harness can actually serve before it reaches the
 * sandbox's environment: a Claude model id for the Claude harness, a gateway reference (`provider/model`) for
 * opencode / opencode-acp, or an Antigravity model id for antigravity. Anything else is ignored, never forwarded.
 */
export function agentModelForHarness(model: string | null | undefined, harness: AgentHarness): string | null {
  const value = model?.trim()
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(value)) return null
  if (harness === "opencode") return value.includes("/") ? value : null
  if (isAcpHarness(harness)) return ACP_HARNESS_PROFILES[harness].modelPattern.test(value) ? value : null
  return /^claude-[A-Za-z0-9._-]+$/.test(value) ? value : null
}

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
