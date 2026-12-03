/**
 * Who may start whom, for start_agent_thread: the named-agent allowlist and the no-escalation rule.
 *
 * ALLOWLIST. The caller and the agent it starts must both be on AGENT_THREAD_SPAWN_AGENT_IDS (lib/agent-thread-spawn-config.ts). An
 * administrator opts agents in by id, one by one; an agent that was never listed can neither start threads nor be started by one.
 *
 * NO ESCALATION. A thread started by an agent must never be able to do something the starting agent could not. The person is the same
 * and the run is attributed to them, so the question is what the TARGET agent can reach that the CALLER cannot. Starting the caller's
 * own agent is always safe (identical privileges). Starting a different agent is refused when it is more privileged in any of:
 *   - a WRITE grant on this workspace (a read-only caller may not start a writer; the MCP gate already requires WRITE of the caller,
 *     so this is defence in depth);
 *   - the DEVELOPER sandbox class (shell, toolchain and database in the sandbox);
 *   - the person's own connected third-party accounts (a personal agent of theirs that may use them);
 *   - organization admin capabilities (AgentOrgAdminGrant), judged per organization and capability.
 * `escalationReason` is pure so the rule can be tested exhaustively; `loadAgentPrivilege` reads the facts it compares.
 */
import type { AppPrismaClient } from "@/lib/db"
import { liveGrantedWorkspaceIds } from "@/lib/agent-access"
import { agentMayUseOwnerConnectors, type AgentRecord } from "@/lib/agent-ownership"
import { readAgentSandboxClass } from "@/lib/agent-sandbox-class"
import type { SandboxClass } from "@/lib/agent-runtime-snapshots"

export type AgentPrivilege = {
  writesWorkspace: boolean
  sandboxClass: SandboxClass
  usesOwnerConnectors: boolean
  /** `<organizationId>:<capability>` for every live org admin grant. */
  orgAdminGrants: ReadonlySet<string>
}

const SANDBOX_RANK: Record<SandboxClass, number> = { STANDARD: 0, DEVELOPER: 1 }

/** The first way `target` can do more than `caller`, as a sentence for the calling agent, or null when it cannot do more. Pure. */
export function escalationReason(caller: AgentPrivilege, target: AgentPrivilege): string | null {
  if (target.writesWorkspace && !caller.writesWorkspace) return "that agent can write to this workspace and you cannot"
  if (SANDBOX_RANK[target.sandboxClass] > SANDBOX_RANK[caller.sandboxClass]) return "that agent runs in a more capable sandbox than yours"
  if (target.usesOwnerConnectors && !caller.usesOwnerConnectors) return "that agent can use the person's connected accounts and you cannot"
  for (const grant of target.orgAdminGrants) {
    if (!caller.orgAdminGrants.has(grant)) return "that agent holds an organization admin capability you do not hold"
  }
  return null
}

export async function loadAgentPrivilege(
  prisma: AppPrismaClient,
  agent: AgentRecord,
  context: { userId: string; workspaceId: string },
): Promise<AgentPrivilege> {
  const [writable, sandboxClass, grants] = await Promise.all([
    liveGrantedWorkspaceIds(agent, "WRITE"),
    readAgentSandboxClass(prisma, agent.id),
    prisma.agentOrgAdminGrant.findMany({ where: { agentId: agent.id, revokedAt: null }, select: { organizationId: true, capability: true } }),
  ])
  return {
    writesWorkspace: writable.includes(context.workspaceId),
    sandboxClass,
    usesOwnerConnectors: agentMayUseOwnerConnectors(agent, context.userId),
    orgAdminGrants: new Set(grants.map((grant) => grant.organizationId + ":" + grant.capability)),
  }
}
