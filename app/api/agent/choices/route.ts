import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import { listRunnableAgents } from "@/lib/agent-run-identity"
import { agentModelLabel } from "@/lib/agent-models"
import { loadAgentModelCatalog } from "@/lib/agent-model-catalog"
import { resolveAgentHarness, resolveEffectiveAgentHarness } from "@/lib/agent-harness"
import { loadAgentHarnesses } from "@/lib/agent-harness-store"
import { connectorDefinition, connectorAccessView } from "@/lib/mcp-connectors/config"
import { listConnectedGrants } from "@/lib/mcp-connectors/store"
import { trustedCompassBaseUrl } from "@/lib/compass-url"
import { agentOwnModel, deploymentDefaultModel, selectableTurnModelsForEnabledHarnesses } from "@/lib/agent-turn-model"

export const dynamic = "force-dynamic"

/**
 * The agents the signed-in member can pick in a workspace, the one a run would use by default, and the models a turn may be
 * pinned to. Backs the chat's agent and model selectors and the Send to agent menu. Names the workspace by id (the chat) or by
 * slugs (the menu); either way the caller must be a member, and a non-member gets the same empty answer as a workspace with
 * no agents.
 *
 * `models` is empty when the deployment cannot honour a choice (Bedrock), which is also when the chat hides its model picker.
 * `modelLabels` names every model id the client may need to display (the options, the deployment default and each agent's own
 * model), so the client never guesses a label. The model lists carry nothing workspace-specific: the built-in assistant
 * can be pinned too.
 */
export async function GET(request: Request) {
  const session = await auth()
  if (!session?.user?.id) return new Response("Unauthorized", { status: 401 })
  const url = new URL(request.url)
  const workspaceId = url.searchParams.get("workspaceId")
  const orgSlug = url.searchParams.get("orgSlug")
  const workspaceSlug = url.searchParams.get("workspaceSlug")
  const prisma = getPrisma()
  const where = workspaceId
    ? { id: workspaceId, members: { some: { userId: session.user.id } } }
    : orgSlug && workspaceSlug
      ? { slug: workspaceSlug, organization: { slug: orgSlug }, members: { some: { userId: session.user.id } } }
      : null
  const workspace = where ? await prisma.workspace.findFirst({ where, select: { id: true } }) : null
  const empty = Response.json({ agents: [], defaultAgentId: null, models: [], deploymentModel: null, modelLabels: {}, connectors: [] })
  if (!workspace) return empty
  const harness = resolveAgentHarness(process.env.AGENT_HARNESS)
  const { agents, defaultAgentId } = await listRunnableAgents(prisma, { userId: session.user.id, workspaceId: workspace.id })
  const agentHarnesses = await loadAgentHarnesses(prisma, agents.map((a) => a.id))
  const models = selectableTurnModelsForEnabledHarnesses()
  const deploymentModel = deploymentDefaultModel(harness)
  const agentList = agents.map((agent) => {
    const configuredHarness = agentHarnesses.get(agent.id) ?? null
    const resolved = resolveEffectiveAgentHarness({ agentHarness: configuredHarness, model: agent.model })
    const effectiveHarness = resolved.ok ? resolved.harness : (configuredHarness ?? harness)
    return { id: agent.id, name: agent.name, shared: agent.ownerType === "WORKSPACE", model: agentOwnModel(agent.model, effectiveHarness), harness: configuredHarness }
  })
  const labelled = new Set<string>([deploymentModel, ...agentList.flatMap((agent) => (agent.model ? [agent.model] : []))])
  // An agent can own a gateway-catalog model (set in agent setup) that the curated chat menu does not list: show its catalog
  // name when the catalog is readable, else the bare id. The chat menu itself stays on the curated list.
  const needsCatalogName = [...labelled].some((id) => agentModelLabel(id) === id)
  const catalog = needsCatalogName ? await loadAgentModelCatalog(process.env) : null
  const modelLabels = Object.fromEntries([...labelled].map((id) => [id, agentModelLabel(id) !== id ? agentModelLabel(id) : (catalog?.find((option) => option.value === id)?.label ?? id)]))
  // The caller's own connected third-party accounts, for the chat's Tools menu. Whether a turn actually gets them depends on
  // the agent that answers (see app/api/agent/turn/route.ts); the client decides that from the agent it has selected.
  const grants = await listConnectedGrants(session.user.id, trustedCompassBaseUrl().origin, prisma).catch(() => [])
  const connectors = grants.flatMap((grant) => {
    const definition = connectorDefinition(grant.slug)
    if (!definition) return []
    return [{ slug: grant.slug, name: definition.displayName, access: connectorAccessView(definition, grant.scope).accessLevel }]
  })
  return Response.json({ agents: agentList, defaultAgentId, models, deploymentModel, modelLabels, connectors })
}
