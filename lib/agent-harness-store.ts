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
import {
  parseAgentHarness,
  resolveEffectiveAgentHarness,
  type AgentHarness,
  type EffectiveHarnessResolution,
} from "@/lib/agent-harness"

/** An agent's configured harness, or null (deployment default). Tolerates migration 133 being unapplied. */
export async function readAgentHarness(prisma: AppPrismaClient, agentId: string): Promise<AgentHarness | null> {
  try {
    const row = await prisma.agent.findUnique({ where: { id: agentId }, select: { harness: true } })
    return parseAgentHarness(row?.harness)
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
    return new Map(rows.map((row) => [row.id, parseAgentHarness(row.harness)]))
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
  const agentHarness = input.agentId ? await readAgentHarness(prisma, input.agentId) : null
  return resolveEffectiveAgentHarness({ agentHarness, env: input.env })
}
