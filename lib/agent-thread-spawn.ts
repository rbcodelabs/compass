/**
 * start_agent_thread: a thread of a named cloud agent starts another thread and keeps the link to it.
 *
 * This reverses a deliberate rule of lib/agent-task-trigger.ts (MCP writes never start runs, so chains of agents cannot start runs
 * nobody asked for). It was approved for this tool only (SOL-40) on these terms, all enforced here and not by the model:
 *
 *   1. the caller is a LIVE run of a NAMED cloud agent (an AGENT_TURN key with an agent id). The built-in assistant has no launch
 *      path outside the chat turn route, so it cannot spawn yet;
 *   2. the run is attributed to the SAME person (invoked_by_user_id), who must be allowed to run the chosen agent (resolveRunAgent),
 *      is under their own daily usage limit, and the agent is under its concurrent and daily caps (lib/agent-limits.ts);
 *   3. spawn limits: depth, per run, and per tree (lib/links/thread-links.ts), read from the parent links;
 *   4. the child conversation and its parent link are written in ONE transaction, then the run is created and its sandbox started
 *      after the response, exactly like a task assignment. A failure after the conversation exists removes it again.
 *
 * The child conversation belongs to the person, so it shows in their list and the usual access rules apply to it. An expected
 * refusal is returned as a sentence the calling agent can act on, never thrown.
 */
import { after } from "next/server"
import { randomUUID } from "node:crypto"
import getPrisma, { type AppPrismaClient } from "@/lib/db"
import { ok, fail } from "@/lib/mcp-output"
import { getMcpActor } from "@/lib/mcp-authz"
import { authorColumn } from "@/lib/agent-attribution"
import { checkAgentRunCaps, checkAgentUsageLimit } from "@/lib/agent-limits"
import { resolveWorkspaceAgentModel } from "@/lib/workspace-anthropic-key"
import { resolveGatewayCredential, resolveAgentHarness } from "@/lib/agent-harness"
import { getGoldenSnapshotId } from "@/lib/agent-runtime-config"
import { resolveRunSnapshot } from "@/lib/agent-sandbox-class"
import { getRuntimeSnapshot } from "@/lib/agent-runtime-snapshots"
import { AgentSelectionError, resolveRunAgent } from "@/lib/agent-run-identity"
import { AgentRunError, DEFAULT_AGENT_RUN_BUDGET_MS, agentRunAttributionAvailable, agentRunsAvailable, createAgentRun } from "@/lib/agent-runs"
import { launchQueuedAgentRun, type LaunchContext } from "@/lib/agent-run-launch"
import { workspaceFraming } from "@/lib/agent-run-sandbox"
import { trustedCompassBaseUrl } from "@/lib/compass-url"
import { agentRunCredentialSource, logAgentRunCredentialSource } from "@/lib/agent-credential-source"
import { runTypedLinkTransaction } from "@/lib/typed-links"
import { checkSpawnLimits, descendantsOf, discardSpawnedThread, lineageOf, recordSpawnLink, spawnsSince } from "@/lib/links/thread-links"

const PROMPT_MAX = 8000
const TITLE_MAX = 80

export type SpawnDeps = {
  prisma: AppPrismaClient
  getSnapshotId: () => Promise<string | null>
  /** Runs the task after the caller has its answer; falls back to running it inline outside a request scope. */
  defer: (task: () => Promise<unknown>) => Promise<void> | void
  launch: (context: LaunchContext) => Promise<unknown>
  origin: () => string
  env: Record<string, string | undefined>
}

async function defaultDefer(task: () => Promise<unknown>) {
  try {
    after(task)
    return
  } catch {
    // Not inside a request (a script or a test): there is no response to be late for, so just run it.
  }
  await task()
}

function defaultDeps(): SpawnDeps {
  return {
    prisma: getPrisma(),
    getSnapshotId: getGoldenSnapshotId,
    defer: defaultDefer,
    launch: launchQueuedAgentRun,
    origin: () => trustedCompassBaseUrl().origin,
    env: process.env,
  }
}

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length > max ? trimmed.slice(0, max - 1) + "…" : trimmed
}

export async function startAgentThread(
  input: { workspaceId: string; prompt: string; title?: string; agentId?: string },
  overrides: Partial<SpawnDeps> = {},
) {
  const deps: SpawnDeps = { ...defaultDeps(), ...overrides }
  const { prisma } = deps
  const actor = getMcpActor()

  // 1. Only a live run of a named cloud agent.
  if (actor.purpose !== "AGENT_TURN" || !actor.userId || !actor.agentId || !actor.credentialId) {
    return fail("Only a running named agent can start a thread. The built-in assistant cannot yet.")
  }
  if (actor.scopeWorkspaceId !== input.workspaceId) return fail("Workspace not found or access denied: " + input.workspaceId)
  const userId = actor.userId
  const prompt = input.prompt.trim()
  if (!prompt) return fail("A prompt is required: say what the new thread should do.")
  if (prompt.length > PROMPT_MAX) return fail("The prompt is too long (" + prompt.length + " characters, limit " + PROMPT_MAX + "). Put long material in a doc and point to it.")

  const parentRun = await prisma.agentRun.findFirst({
    where: { apiKeyId: actor.credentialId, status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, conversationId: true, workspaceId: true, createdAt: true },
  })
  if (!parentRun || parentRun.workspaceId !== input.workspaceId) return fail("No live run found for this call, so no thread was started.")
  const parentId = parentRun.conversationId

  // 3. Spawn limits, read from the parent links.
  const lineage = await lineageOf(prisma, input.workspaceId, parentId)
  const spawnedThisTurn = await spawnsSince(prisma, input.workspaceId, parentId, parentRun.createdAt)
  const descendants = await descendantsOf(prisma, input.workspaceId, lineage.rootId)
  const limit = checkSpawnLimits({ parentDepth: lineage.depth, spawnedThisTurn, descendantsUnderRoot: descendants.length })
  if (!limit.allowed) return fail("No thread was started. " + limit.message, { code: limit.code })

  // 2. The person may run this agent here, and is under every limit.
  let runAgent
  try {
    runAgent = await resolveRunAgent(prisma, { userId, workspaceId: input.workspaceId, requestedAgentId: input.agentId ?? actor.agentId })
  } catch (error) {
    if (error instanceof AgentSelectionError) {
      return fail("No thread was started: that agent is not available to run for you in this workspace right now.", { code: error.code })
    }
    throw error
  }
  if (!runAgent) return fail("No thread was started: the agent could not be resolved.")

  if (!(await agentRunsAvailable(prisma)) || !(await agentRunAttributionAvailable(prisma))) {
    return fail("No thread was started: background agent runs are not available on this deployment yet.")
  }
  const harness = resolveAgentHarness(deps.env.AGENT_HARNESS)
  const resolvedModel = harness === "claude" ? await resolveWorkspaceAgentModel(prisma, input.workspaceId, deps.env) : null
  const gatewayApiKey = harness === "opencode" ? await resolveGatewayCredential(deps.env) : undefined
  const snapshotId = await deps.getSnapshotId()
  if (!snapshotId || (resolvedModel !== null && !resolvedModel.ok) || (harness === "opencode" && !gatewayApiKey)) {
    return fail("No thread was started: the agent runtime is not set up on this deployment.")
  }
  const picked = await resolveRunSnapshot(
    prisma,
    { workspaceId: input.workspaceId, agentId: runAgent.id },
    { getStandardSnapshotId: async () => snapshotId, getDeveloperSnapshotId: async () => (await getRuntimeSnapshot("DEVELOPER"))?.snapshotId ?? null },
  )
  if (!picked.ok) return fail("No thread was started: " + picked.message)

  const usage = await checkAgentUsageLimit(userId)
  if (!usage.allowed) return fail("No thread was started: " + usage.reason, { code: "USER_LIMIT_REACHED" })
  const capped = await checkAgentRunCaps(prisma, runAgent.id)
  if (!capped.allowed) return fail("No thread was started: " + capped.reason, { code: "AGENT_CAP_REACHED" })

  const workspace = await prisma.workspace.findFirst({
    where: { id: input.workspaceId },
    select: { id: true, name: true, slug: true, organization: { select: { slug: true } } },
  })
  if (!workspace) return fail("Workspace not found or access denied: " + input.workspaceId)
  const parent = await prisma.agentConversation.findFirst({ where: { id: parentId }, select: { title: true } })
  const parentTitle = parent?.title?.trim() || "Untitled thread"

  // 4. The child conversation and its parent link, in one transaction.
  const childId = randomUUID()
  const title = clip(input.title?.trim() || prompt.split("\n")[0], TITLE_MAX)
  await runTypedLinkTransaction(prisma, async (tx) => {
    await tx.agentConversation.create({ data: { id: childId, workspaceId: input.workspaceId, userId, title, updatedAt: new Date() }, select: { id: true } })
    await recordSpawnLink(tx, { workspaceId: input.workspaceId, parentId, childId })
  })

  const instruction =
    "You were started by another agent thread (\"" + parentTitle + "\", id " + parentId + ") to do the following. " +
    "That thread will read this one back, so finish with a short summary of what you did, what you found and anything left open.\n\n" + prompt

  let created
  try {
    await prisma.agentMessage.create({ data: { conversationId: childId, role: "user", content: instruction, ...(await authorColumn(prisma, userId)) }, select: { id: true } })
    created = await createAgentRun({
      prisma,
      conversationId: childId,
      workspaceId: input.workspaceId,
      userId,
      agentId: runAgent.id,
      invokedByUserId: userId,
      kind: "CHAT",
      budgetMs: DEFAULT_AGENT_RUN_BUDGET_MS,
    })
  } catch (error) {
    // Nothing started, so leave nothing behind: the person must not find an empty thread they never asked for.
    try {
      await runTypedLinkTransaction(prisma, (tx) => discardSpawnedThread(tx, childId))
    } catch (cleanupError) {
      console.error("[agent-thread-spawn] cleanup of an unstarted thread failed", cleanupError)
    }
    if (error instanceof AgentRunError) return fail("No thread was started: " + error.message, { code: error.code })
    throw error
  }

  logAgentRunCredentialSource({ runId: created.run.id, workspaceId: input.workspaceId, source: agentRunCredentialSource({ harness, model: resolvedModel?.ok ? resolvedModel : undefined }) })

  const fullPrompt = [
    workspaceFraming({ id: workspace.id, name: workspace.name, orgSlug: workspace.organization.slug, workspaceSlug: workspace.slug }),
    "User: " + instruction,
    "Assistant:",
  ].join("\n\n")

  await deps.defer(() =>
    deps.launch({
      prisma,
      run: created.run,
      workerToken: created.workerToken,
      sandboxName: created.sandboxName,
      userId,
      workspace: { id: workspace.id },
      agent: runAgent,
      prompt: fullPrompt,
      snapshotId: picked.snapshotId,
      harness,
      model: resolvedModel?.ok ? resolvedModel : undefined,
      gatewayApiKey,
      budgetMs: DEFAULT_AGENT_RUN_BUDGET_MS,
      mcpBaseUrl: deps.origin(),
      bypassSecret: deps.env.MCP_BYPASS_SECRET,
    }),
  )

  const url = "/" + workspace.organization.slug + "/" + workspace.slug + "/agent?c=" + childId
  return ok(
    "Started thread \"" + title + "\" (" + childId + ") with " + runAgent.name + ". It runs in the background, linked to this thread. Read it later with read_agent_thread.\n" + url,
    { threadId: childId, runId: created.run.id, agentName: runAgent.name, parentId, depth: lineage.depth + 1, url },
  )
}
