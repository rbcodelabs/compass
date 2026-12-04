/**
 * Per-agent execution harness selection (migration 133).
 *
 * `agents.harness` is nullable: NULL means "use the deployment default (`AGENT_HARNESS`)".
 * Read tolerantly (deliberately excluded from the shared agent select) so a deployment
 * where migration 133 is not yet applied continues using the deployment default cleanly.
 *
 * Fails closed at run time: if an agent specifies a harness that is not in
 * `AGENT_ENABLED_HARNESSES` (or the deployment default), the run is REFUSED rather than
 * silently downgraded to Claude.
 */

import type { AppPrismaClient } from "@/lib/db"
import type { AgentHarness, EffectiveHarnessResolution } from "@/lib/agent-harness"

function parseHarnessLocal(value: unknown): AgentHarness | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().toLowerCase()
  if (normalized === "claude" || normalized === "opencode" || normalized === "antigravity" || normalized === "opencode-acp") {
    return normalized
  }
  return null
}

function enabledHarnessesLocal(env: Record<string, string | undefined>): AgentHarness[] {
  const defaultHarness = parseHarnessLocal(env.AGENT_HARNESS) ?? "claude"
  const out: AgentHarness[] = [defaultHarness]
  for (const part of (env.AGENT_ENABLED_HARNESSES ?? "").split(",")) {
    const parsed = parseHarnessLocal(part)
    if (parsed && !out.includes(parsed)) out.push(parsed)
  }
  return out
}

/** An agent's configured harness, or null (deployment default). Tolerates migration 133 being unapplied. */
export async function readAgentHarness(prisma: AppPrismaClient, agentId: string): Promise<AgentHarness | null> {
  try {
    const row = await prisma.agent.findUnique({ where: { id: agentId }, select: { harness: true } })
    return parseHarnessLocal(row?.harness)
  } catch (error) {
    console.error("[agent-harness-store] could not read agent harness", error instanceof Error ? error.message : "unknown error")
    return null
  }
}

/** Configured harnesses for a set of agents, for settings screens. Empty when migration 133 is not applied. */
export async function loadAgentHarnesses(prisma: AppPrismaClient, agentIds: string[]): Promise<Map<string, AgentHarness | null>> {
  if (!agentIds.length) return new Map()
  try {
    const rows = await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, harness: true } })
    return new Map(rows.map((row) => [row.id, parseHarnessLocal(row.harness)]))
  } catch (error) {
    console.error("[agent-harness-store] could not load agent harnesses", error instanceof Error ? error.message : "unknown error")
    return new Map()
  }
}

/** Resolves the effective harness for a run, failing closed if the agent's harness is disabled on this deployment. */
export async function resolveRunHarness(
  prisma: AppPrismaClient,
  input: { agentId: string | null; env?: Record<string, string | undefined> },
): Promise<EffectiveHarnessResolution> {
  const env = input.env ?? process.env
  const agentHarness = input.agentId ? await readAgentHarness(prisma, input.agentId) : null
  const deploymentHarness = parseHarnessLocal(env.AGENT_HARNESS) ?? "claude"
  if (!agentHarness) return { ok: true, harness: deploymentHarness }
  if (!enabledHarnessesLocal(env).includes(agentHarness)) {
    return {
      ok: false,
      code: "HARNESS_DISABLED",
      message: `This agent is configured to run on the "${agentHarness}" harness, which is not enabled on this deployment.`,
    }
  }
  return { ok: true, harness: agentHarness }
}
