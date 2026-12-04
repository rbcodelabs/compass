/**
 * MCP tools for managing a workspace SHARED (WORKSPACE-owned) cloud agent -
 * the counterpart, over MCP, of the Settings > Agents UI server actions in
 * app/settings/agents/actions.ts (createCloudAgent / updateCloudAgent).
 *
 * Deliberately scoped to WORKSPACE-owned agents only: a personal (USER-owned)
 * agent belongs to the person who created it in the Settings UI and is not a
 * workspace-governed object, so it is out of scope here. See the linked
 * Opportunity/Solution in Compass for the full rationale.
 *
 * Authorization: list_agents and get_agent are ordinary member reads (gated
 * assertWorkspaceMember in lib/mcp-tool-gates.ts). create_agent and
 * update_agent are human-administrator-only: lib/mcp-tool-gates.ts denies
 * both outright for an AGENT/AGENT_TURN identity (AGENT_TOOL_POLICY = DENY),
 * the same posture as update_workspace_module, and then gates them with
 * assertWorkspaceAdmin. The handlers below additionally require a resolved
 * human userId before writing, so a SERVICE key (which bypasses the gate
 * entirely) cannot create or edit an agent with no human to attribute it to.
 */
import getPrisma from "@/lib/db"
import { getMcpActor } from "@/lib/mcp-authz"
import { fail, ok } from "@/lib/mcp-output"
import {
  AGENT_OWNERSHIP_SELECT,
  agentInvokePolicy,
  agentOwner,
  findAgentById,
  withAgentColumns,
  type AgentInvokePolicy,
  type AgentRecord,
} from "@/lib/agent-ownership"
import { nameValue, descriptionValue, instructionsValue, invokePolicyValue, isMissingColumn } from "@/lib/agent-validation"
import { parseAgentModelWithCatalog } from "@/lib/agent-model-catalog"
import { getAgentRunCaps, parseAgentCap } from "@/lib/agent-limits"

const NO_MATCH_ID = "00000000-0000-0000-0000-000000000000"

/** The WORKSPACE-owned agents of this workspace, tolerating a database where migration 098 (ownerType/ownerWorkspaceId) is not applied yet (then there are none). */
async function listWorkspaceCloudAgents(prisma: ReturnType<typeof getPrisma>, workspaceId: string): Promise<AgentRecord[]> {
  const rows = (await withAgentColumns(({ select, extended }) =>
    prisma.agent.findMany({
      where: extended ? { ownerType: "WORKSPACE", ownerWorkspaceId: workspaceId } : { id: NO_MATCH_ID },
      select,
      orderBy: { name: "asc" },
    })
  )) as AgentRecord[]
  // Belt and suspenders: re-check ownership in memory, the same way lib/agent-ownership.ts listing helpers do.
  return rows.filter((agent) => {
    const owner = agentOwner(agent)
    return owner?.type === "WORKSPACE" && owner.workspaceId === workspaceId
  })
}

/** The WORKSPACE-owned agent, only if it belongs to this workspace. Same not-found phrasing whether it is missing, belongs to another workspace, or is personal: an id must not leak which is which. */
async function findWorkspaceCloudAgent(prisma: ReturnType<typeof getPrisma>, workspaceId: string, agentId: string): Promise<AgentRecord | null> {
  const agent = await findAgentById(prisma, agentId)
  if (!agent) return null
  const owner = agentOwner(agent)
  if (!owner || owner.type !== "WORKSPACE" || owner.workspaceId !== workspaceId) return null
  return agent
}

function describeAgent(agent: AgentRecord) {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description ?? null,
    status: agent.status,
    instructions: agent.instructions ?? null,
    model: agent.model ?? null,
    invokePolicy: agentInvokePolicy(agent),
    ownerType: "WORKSPACE" as const,
    ownerWorkspaceId: (agentOwner(agent) as { type: "WORKSPACE"; workspaceId: string } | null)?.workspaceId ?? null,
  }
}

export async function listAgentsTool(input: { workspaceId: string }) {
  const prisma = getPrisma()
  const agents = await listWorkspaceCloudAgents(prisma, input.workspaceId)
  if (!agents.length) {
    return ok("No shared workspace agents in this workspace. Create one with create_agent, or check Settings > Agents for personal agents, which this tool does not list.", { items: [], count: 0 })
  }
  const items = agents.map(describeAgent)
  const lines = items.map((a) => "- " + a.name + " (" + a.status + ", invoke: " + a.invokePolicy + ") - ID: " + a.id)
  return ok(items.length + " shared workspace agent(s):\n" + lines.join("\n"), { items, count: items.length })
}

export async function getAgentTool(input: { workspaceId: string; agentId: string }) {
  const prisma = getPrisma()
  const agent = await findWorkspaceCloudAgent(prisma, input.workspaceId, input.agentId)
  if (!agent) return fail("Shared workspace agent not found: " + input.agentId)
  const caps = await getAgentRunCaps(prisma, agent.id)
  const data = { ...describeAgent(agent), maxConcurrentRuns: caps.configuredMaxConcurrentRuns, maxRunsPerDay: caps.configuredMaxRunsPerDay }
  return ok(
    "**" + agent.name + "** (" + agent.status + ")\nID: " + agent.id + "\nInvoke policy: " + data.invokePolicy + "\nModel: " + (data.model ?? "(system default)"),
    data
  )
}

export async function createAgentTool(input: {
  workspaceId: string
  name: string
  description?: string
  instructions?: string
  model?: string | null
  invokePolicy?: AgentInvokePolicy
  access?: "READ" | "WRITE"
}) {
  const actor = getMcpActor()
  if (!actor.userId) return fail("Creating a shared workspace agent requires a human administrator identity.")
  const access = input.access ?? "READ"
  if (access !== "READ" && access !== "WRITE") return fail("Invalid access: must be READ or WRITE")
  const prisma = getPrisma()
  // Validators throw a plain Error on bad input; mcp-handler turns any thrown error into a clean
  // isError tool result, so no local try/catch is needed here - only the database write below needs one.
  const data = {
    name: nameValue(input.name),
    description: descriptionValue(input.description),
    instructions: instructionsValue(input.instructions),
    model: await parseAgentModelWithCatalog(input.model),
    kind: "CLOUD" as const,
    status: "ACTIVE" as const,
    ownerType: "WORKSPACE" as const,
    ownerUserId: null,
    ownerWorkspaceId: input.workspaceId,
    invokePolicy: invokePolicyValue(input.invokePolicy) ?? "WORKSPACE_MEMBERS",
    updatedAt: new Date(),
  }
  try {
    const agent = await prisma.$transaction(async (tx) => {
      const created = await tx.agent.create({ data, select: AGENT_OWNERSHIP_SELECT })
      await tx.agentWorkspaceGrant.create({
        data: { agentId: created.id, workspaceId: input.workspaceId, access, grantedByUserId: actor.userId as string, updatedAt: new Date() },
        select: { id: true },
      })
      return created
    })
    return ok(
      "**Shared workspace agent created**\nID: " + agent.id + "\nName: " + agent.name + "\nAccess granted in this workspace: " + access,
      describeAgent(agent as AgentRecord)
    )
  } catch (error) {
    if (isMissingColumn(error)) return fail("Shared (cloud) workspace agents are not available yet on this database. Try again after the pending migration finishes.")
    throw error
  }
}

export async function updateAgentTool(input: {
  workspaceId: string
  agentId: string
  name?: string
  description?: string | null
  instructions?: string | null
  model?: string | null
  invokePolicy?: AgentInvokePolicy
  status?: "ACTIVE" | "SUSPENDED"
  maxConcurrentRuns?: number | null
  maxRunsPerDay?: number | null
}) {
  const actor = getMcpActor()
  if (!actor.userId) return fail("Editing a shared workspace agent requires a human administrator identity.")
  const prisma = getPrisma()
  const agent = await findWorkspaceCloudAgent(prisma, input.workspaceId, input.agentId)
  if (!agent) return fail("Shared workspace agent not found: " + input.agentId)
  // Validators throw a plain Error on bad input; mcp-handler turns any thrown error into a clean
  // isError tool result, so no local try/catch is needed here - only the database write below needs one.
  const data: Record<string, unknown> = { updatedAt: new Date() }
  if (input.name !== undefined) data.name = nameValue(input.name)
  if (input.description !== undefined) data.description = descriptionValue(input.description)
  if (input.instructions !== undefined) data.instructions = instructionsValue(input.instructions)
  if (input.model !== undefined && (input.model ?? null) !== (agent.model ?? null)) data.model = await parseAgentModelWithCatalog(input.model)
  if (input.invokePolicy !== undefined) data.invokePolicy = invokePolicyValue(input.invokePolicy)
  if (input.status !== undefined) {
    if (input.status !== "ACTIVE" && input.status !== "SUSPENDED") throw new Error("Invalid agent status")
    data.status = input.status
  }
  const capsRequested = input.maxConcurrentRuns !== undefined || input.maxRunsPerDay !== undefined
  if (capsRequested) {
    if (input.maxConcurrentRuns !== undefined) data.maxConcurrentRuns = parseAgentCap(input.maxConcurrentRuns, "maxConcurrentRuns")
    if (input.maxRunsPerDay !== undefined) data.maxRunsPerDay = parseAgentCap(input.maxRunsPerDay, "maxRunsPerDay")
  }
  try {
    await prisma.agent.update({ where: { id: input.agentId }, data, select: { id: true } })
  } catch (error) {
    if (capsRequested && isMissingColumn(error)) return fail("Run limits are not available yet on this database. Try again after the pending migration finishes.")
    if (isMissingColumn(error)) return fail("Shared (cloud) workspace agents are not available yet on this database. Try again after the pending migration finishes.")
    throw error
  }
  const updated = await findAgentById(prisma, input.agentId)
  return ok("**Shared workspace agent updated**\nID: " + input.agentId, updated ? describeAgent(updated) : { id: input.agentId })
}
