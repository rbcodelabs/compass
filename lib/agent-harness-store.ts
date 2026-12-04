/**
 * Per-agent execution harness selection (migration 133) + unified per-turn resolution.
 *
 * `agents.harness` is nullable: NULL defers to model inference, then the deployment default
 * (`AGENT_HARNESS`). Read tolerantly (deliberately excluded from the shared agent select) so a
 * deployment where migration 133 is not yet applied continues working cleanly.
 *
 * Resolution order (via `lib/agent-harness-resolve.ts`):
 *   conversationHarness > agent.harness > infer from model id > deployment default (AGENT_HARNESS).
 *
 * Fails closed at run time on disabled harnesses or cross-family model/harness mismatches.
 */

import type { AppPrismaClient } from "@/lib/db"
import {
  parseAgentHarness,
  resolveEffectiveAgentHarness,
  type AgentHarness,
  type EffectiveHarnessResolution,
} from "@/lib/agent-harness-resolve"

/** An agent's configured harness, or null (defer to model inference / deployment default). Tolerates migration 133 being unapplied. */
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

/**
 * Resolves the effective harness for a run:
 *   conversationHarness > agent.harness > infer from model > AGENT_HARNESS fallback.
 * Fails closed on disabled harnesses or cross-family model/harness mismatches.
 */
export async function resolveRunHarness(
  prisma: AppPrismaClient,
  input: {
    agentId: string | null
    conversationHarness?: AgentHarness | null
    model?: string | null
    env?: Record<string, string | undefined>
  },
): Promise<EffectiveHarnessResolution> {
  const agentHarness = input.agentId ? await readAgentHarness(prisma, input.agentId) : null
  return resolveEffectiveAgentHarness({
    conversationHarness: input.conversationHarness ?? null,
    agentHarness,
    model: input.model ?? null,
    env: input.env,
  })
}
