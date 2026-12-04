/**
 * Pure agent harness resolution engine (no DB or runtime side effects).
 *
 * Kept separate from `lib/agent-harness.ts` so `lib/agent-harness-store.ts` can share a single
 * source of truth without being broken by unit tests that partially mock `@/lib/agent-harness`.
 *
 * Resolution order per turn:
 *   1. Explicit conversation / turn override (`conversationHarness`, if set and enabled)
 *   2. Agent's configured harness (`agentHarness` from `agents.harness`, if set and enabled)
 *   3. Inferred from the effective model id (`claude-*` -> `claude`, `gemini-*` -> `antigravity`,
 *      `provider/model` -> `opencode-acp`, or `opencode` when only the legacy SDK harness is enabled)
 *   4. Deployment default (`AGENT_HARNESS`, fallback only — never an override)
 *
 * Fails closed:
 *   - `HARNESS_DISABLED`: an explicit override, agent harness, or model-inferred harness is not in
 *     `AGENT_ENABLED_HARNESSES` (plus the deployment default).
 *   - `MODEL_HARNESS_MISMATCH`: a recognized model id belongs to a different model family than the
 *     resolved harness (never silently runs a different model family).
 */

import { ACP_HARNESS_PROFILES, isAcpHarness, type AcpHarnessId } from "@/lib/agent-acp-profiles"

export type AgentHarness = "claude" | "opencode" | AcpHarnessId

export const ALL_AGENT_HARNESSES: readonly AgentHarness[] = ["claude", "opencode", "antigravity", "opencode-acp"]

export const AGENT_HARNESS_LABELS: Readonly<Record<AgentHarness, string>> = {
  claude: "Claude (Agent SDK)",
  opencode: "OpenCode (AI Gateway)",
  antigravity: "Gemini Antigravity (ACP)",
  "opencode-acp": "OpenCode (ACP)",
}

export const DEFAULT_AGENT_HARNESS: AgentHarness = "claude"

const MODEL_SHAPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/
const CLAUDE_MODEL_RE = /^claude-[A-Za-z0-9._-]+$/
const GEMINI_MODEL_RE = /^gemini-[A-Za-z0-9._-]+$/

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
 * Deployment fallback default from `AGENT_HARNESS`. Anything other than a recognized non-Claude
 * harness id is Claude: a typo in a deployment variable must not silently move production traffic
 * onto an experimental harness.
 */
export function resolveAgentHarness(deploymentValue?: string | null): AgentHarness {
  return parseAgentHarness(deploymentValue) ?? DEFAULT_AGENT_HARNESS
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

/**
 * The model an agent row asks for, or null if the harness cannot serve it. Checked against the
 * shape the harness can actually serve before it reaches the sandbox's environment:
 *   - `claude`: `claude-*`
 *   - `antigravity`: `gemini-*`
 *   - `opencode` / `opencode-acp`: `provider/model`
 * Anything else is ignored, never forwarded.
 */
export function agentModelForHarness(model: string | null | undefined, harness: AgentHarness): string | null {
  const value = model?.trim()
  if (!value || !MODEL_SHAPE_RE.test(value)) return null
  if (harness === "opencode") return value.includes("/") ? value : null
  if (isAcpHarness(harness)) return ACP_HARNESS_PROFILES[harness].modelPattern.test(value) ? value : null
  return CLAUDE_MODEL_RE.test(value) ? value : null
}

/**
 * Infers the harness that owns a model id:
 *   - `claude-*`       -> `"claude"`
 *   - `gemini-*`       -> `"antigravity"`
 *   - `provider/model` -> `"opencode-acp"` (or `"opencode"` when `enabled` includes `"opencode"` without `"opencode-acp"`)
 * Returns null for blank, malformed, or unrecognized model ids.
 */
export function inferHarnessFromModel(
  model: string | null | undefined,
  enabled?: readonly AgentHarness[],
): AgentHarness | null {
  const value = model?.trim()
  if (!value || !MODEL_SHAPE_RE.test(value)) return null
  if (CLAUDE_MODEL_RE.test(value)) return "claude"
  if (GEMINI_MODEL_RE.test(value)) return "antigravity"
  if (ACP_HARNESS_PROFILES["opencode-acp"].modelPattern.test(value)) {
    if (enabled && !enabled.includes("opencode-acp") && enabled.includes("opencode")) {
      return "opencode"
    }
    return "opencode-acp"
  }
  return null
}

export type EffectiveHarnessSource = "conversation" | "agent" | "model" | "deployment"

export type EffectiveHarnessResolution =
  | { ok: true; harness: AgentHarness; source: EffectiveHarnessSource }
  | { ok: false; code: "HARNESS_DISABLED" | "MODEL_HARNESS_MISMATCH"; source: EffectiveHarnessSource; message: string }

/**
 * Resolves the effective harness for a turn.
 *
 * Precedence:
 *   1. `conversationHarness` (explicit per-conversation / per-turn override)
 *   2. `agentHarness` (`agents.harness`)
 *   3. Inferred from `model` (explicit turn model pick ?? `agent.model`)
 *   4. Deployment default (`AGENT_HARNESS`)
 *
 * Fails closed if the selected/inferred harness is disabled, or if a recognized model id is
 * incompatible with the resolved harness (never silently runs a different model family).
 */
export function resolveEffectiveAgentHarness(input: {
  conversationHarness?: AgentHarness | null
  agentHarness?: AgentHarness | null
  model?: string | null
  env?: Record<string, string | undefined>
}): EffectiveHarnessResolution {
  const env = input.env ?? process.env
  const allowed = enabledAgentHarnesses(env)
  const deploymentHarness = resolveAgentHarness(env.AGENT_HARNESS)
  const rawModel = input.model?.trim() || null
  const inferred = inferHarnessFromModel(rawModel, allowed)

  let harness: AgentHarness
  let source: EffectiveHarnessSource

  if (input.conversationHarness) {
    if (!allowed.includes(input.conversationHarness)) {
      return {
        ok: false,
        code: "HARNESS_DISABLED",
        source: "conversation",
        message: `The requested harness "${input.conversationHarness}" is not enabled on this deployment.`,
      }
    }
    harness = input.conversationHarness
    source = "conversation"
  } else if (input.agentHarness) {
    if (!allowed.includes(input.agentHarness)) {
      return {
        ok: false,
        code: "HARNESS_DISABLED",
        source: "agent",
        message: `This agent is configured to run on the "${input.agentHarness}" harness, which is not enabled on this deployment.`,
      }
    }
    harness = input.agentHarness
    source = "agent"
  } else if (rawModel && inferred) {
    if (!allowed.includes(inferred)) {
      return {
        ok: false,
        code: "HARNESS_DISABLED",
        source: "model",
        message: `Model "${rawModel.slice(0, 60)}" requires the "${inferred}" harness, which is not enabled on this deployment.`,
      }
    }
    harness = inferred
    source = "model"
  } else {
    harness = deploymentHarness
    source = "deployment"
  }

  // Never silently run a different model family when a recognized model id does not match the resolved harness.
  if (rawModel && inferred && agentModelForHarness(rawModel, harness) === null) {
    return {
      ok: false,
      code: "MODEL_HARNESS_MISMATCH",
      source,
      message: `Model "${rawModel.slice(0, 60)}" is not compatible with harness "${harness}". Choose a compatible model or switch the harness.`,
    }
  }

  return { ok: true, harness, source }
}
