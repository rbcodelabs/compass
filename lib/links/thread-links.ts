/**
 * Parent/child links between agent threads (AGENT_THREAD_SPAWNED on the generic entity_links table), and the spawn limits that read them.
 * Lives in lib/links/ because, like conversation-links.ts, it is the one place besides the generic service that may name the EntityLink model.
 *
 * WRITES: recordSpawnLink is the only writer. It runs in the transaction that creates the child conversation, so a child never exists
 * without its parent link and a link never points at a conversation that was not created.
 *
 * LIMITS (lib/agent-thread-spawn-config.ts holds the defaults, the env overrides and the hard ceilings): a thread may start threads,
 * but never without bound.
 *   - depth: a root thread is depth 0; a thread may spawn only while its own depth is below the configured max depth. The default is 1:
 *     a root thread may start threads, a started thread may not. A deployment can raise it, never past the ceiling.
 *   - per run: at most maxPerRun threads per run of the spawning thread.
 *   - per tree: at most maxPerTree descendants in total under the root of the tree.
 *   - per day: at most maxPerDay threads started for one person in one workspace in the trailing 24 hours.
 * The counts are read, then the spawn is written, so two spawns racing in the same instant can overshoot a cap by one. That is accepted:
 * the caps exist to stop loops, and each spawn also has to pass the per-user daily usage limit and the agent run caps.
 *
 * READS apply the conversation access rules: a parent or child is returned only when the viewer may open that conversation.
 */
import type { AppPrismaClient, AppTransactionClient } from "@/lib/db"
import { AGENT_THREAD_SPAWNED_LINK_TYPE } from "@/lib/links/registry"
import { linkEntities, deleteLinksForEntity } from "@/lib/links/service"
import { SPAWN_BOUNDS } from "@/lib/agent-thread-spawn-config"

/** The deepest a tree can ever be walked or counted: the configured max depth is clamped to this ceiling. */
const MAX_WALK_DEPTH = SPAWN_BOUNDS.maxDepth.ceiling

/** Upper bound on links read for one conversation. */
const READ_CAP = 200

type Db = Pick<AppPrismaClient, "entityLink">

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Links parent to child inside the caller transaction. Both conversations must already exist in the workspace.
 * The link is the audit record of who started the thread: `createdById` is the person the work is attributed to, and `attrs` names the
 * agent, its run and the agent the thread runs as (see the registry entry). The per-day cap counts these rows by `createdById`.
 */
export async function recordSpawnLink(
  tx: AppTransactionClient,
  input: { workspaceId: string; parentId: string; childId: string; startedByUserId: string; callerAgentId: string; callerRunId: string; childAgentId: string },
) {
  return linkEntities(tx, {
    linkType: AGENT_THREAD_SPAWNED_LINK_TYPE,
    fromId: input.parentId,
    toId: input.childId,
    expectedWorkspaceId: input.workspaceId,
    origin: "DIRECT",
    ctx: { source: "AGENT", createdById: input.startedByUserId },
    attrs: { callerAgentId: input.callerAgentId, callerRunId: input.callerRunId, childAgentId: input.childAgentId },
    viaInternalWriter: true,
  })
}

/** Best-effort cleanup when a spawn fails after the child conversation and link were written. */
export async function discardSpawnedThread(tx: AppTransactionClient, childId: string): Promise<void> {
  await deleteLinksForEntity(tx, "AGENT_CONVERSATION", [childId])
  await tx.agentMessage.deleteMany({ where: { conversationId: childId } })
  await tx.agentConversation.deleteMany({ where: { id: childId } })
}

// ── Lineage reads ───────────────────────────────────────────────────────────

/** The parent conversation id, or null for a root. */
export async function parentOf(db: Db, workspaceId: string, conversationId: string): Promise<string | null> {
  const row = await db.entityLink.findFirst({
    where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, toId: conversationId },
    select: { fromId: true },
  })
  return row?.fromId ?? null
}

/** Child conversation ids, oldest first. */
export async function childrenOf(db: Db, workspaceId: string, conversationId: string): Promise<string[]> {
  const rows = await db.entityLink.findMany({
    where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, fromId: conversationId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: READ_CAP,
    select: { toId: true },
  })
  return rows.map((row) => row.toId)
}

/** Depth of a thread (0 for a root) and the root of its tree. The walk is bounded, so a corrupt cycle cannot loop. */
export async function lineageOf(db: Db, workspaceId: string, conversationId: string): Promise<{ depth: number; rootId: string }> {
  let current = conversationId
  const seen: Set<string> = new Set([current])
  let depth = 0
  for (let step = 0; step < MAX_WALK_DEPTH + 2; step += 1) {
    const parent = await parentOf(db, workspaceId, current)
    if (!parent || seen.has(parent)) break
    seen.add(parent)
    current = parent
    depth += 1
  }
  return { depth, rootId: current }
}

/** Every descendant of a thread, breadth first, bounded by the depth limit and the read cap. */
export async function descendantsOf(db: Db, workspaceId: string, rootId: string): Promise<string[]> {
  const found: string[] = []
  const seen: Set<string> = new Set([rootId])
  let frontier: string[] = [rootId]
  for (let level = 0; level <= MAX_WALK_DEPTH && frontier.length > 0 && found.length < READ_CAP; level += 1) {
    const rows = await db.entityLink.findMany({
      where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, fromId: { in: frontier } },
      select: { toId: true },
      take: READ_CAP,
    })
    frontier = []
    for (const row of rows) {
      if (seen.has(row.toId)) continue
      seen.add(row.toId)
      found.push(row.toId)
      frontier.push(row.toId)
    }
  }
  return found
}

/** How many threads this conversation started at or after a moment (the start of the spawning run). */
export async function spawnsSince(db: Db, workspaceId: string, parentId: string, since: Date): Promise<number> {
  return db.entityLink.count({ where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, fromId: parentId, createdAt: { gte: since } } })
}

/** How many threads were started for one person in one workspace since a moment (the trailing-24h window of the per-day cap). */
export async function spawnsForUserSince(db: Db, workspaceId: string, userId: string, since: Date): Promise<number> {
  return db.entityLink.count({ where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, createdById: userId, createdAt: { gte: since } } })
}

// ── Limits (pure) ───────────────────────────────────────────────────────────

export type SpawnLimits = { maxDepth: number; maxPerRun: number; maxPerTree: number; maxPerDay: number }
export type SpawnLimitInput = { parentDepth: number; spawnedThisRun: number; descendantsUnderRoot: number; spawnedToday: number }
export type SpawnLimitCode = "DEPTH_LIMIT" | "RUN_LIMIT" | "TREE_LIMIT" | "DAY_LIMIT"
export type SpawnLimitResult = { allowed: true } | { allowed: false; code: SpawnLimitCode; message: string }

export function checkSpawnLimits(input: SpawnLimitInput, limits: SpawnLimits): SpawnLimitResult {
  if (input.parentDepth >= limits.maxDepth) {
    return {
      allowed: false,
      code: "DEPTH_LIMIT",
      message:
        limits.maxDepth <= 1
          ? "A thread that was itself started by another thread cannot start threads. Ask the thread that started you to start more work instead."
          : "This thread is already " + input.parentDepth + " levels deep, which is the limit (" + limits.maxDepth + "). Ask the thread that started you to start more work instead.",
    }
  }
  if (input.spawnedThisRun >= limits.maxPerRun) {
    return { allowed: false, code: "RUN_LIMIT", message: "This run has already started " + input.spawnedThisRun + " threads, which is the limit per run (" + limits.maxPerRun + ")." }
  }
  if (input.descendantsUnderRoot >= limits.maxPerTree) {
    return { allowed: false, code: "TREE_LIMIT", message: "This tree of threads already has " + input.descendantsUnderRoot + " spawned threads, which is the limit (" + limits.maxPerTree + ")." }
  }
  if (input.spawnedToday >= limits.maxPerDay) {
    return { allowed: false, code: "DAY_LIMIT", message: "Agents have already started " + input.spawnedToday + " threads for this person in this workspace in the last 24 hours, which is the daily limit (" + limits.maxPerDay + ")." }
  }
  return { allowed: true }
}

// ── Access-filtered lineage for the read tools ──────────────────────────────

export type ThreadRef = { id: string; title: string; status: string | null }

async function latestRunStatuses(prisma: AppPrismaClient, ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  if (ids.length === 0) return out
  const runs = await prisma.agentRun.findMany({
    where: { conversationId: { in: ids } },
    orderBy: { createdAt: "desc" },
    select: { conversationId: true, status: true },
    take: ids.length * 5,
  })
  for (const run of runs) if (!(run.conversationId in out)) out[run.conversationId] = run.status
  return out
}

/**
 * The parent and children of a conversation that the viewer may open. Anything else is left out, never named.
 * `visibleWhere` is the SAME conversation filter the caller used to find the thread itself (a person's own access rules, or the
 * narrower workspace-only scope of an agent turn), so lineage can never name a thread the reader could not have opened.
 */
export async function visibleLineage(
  prisma: AppPrismaClient,
  input: { workspaceId: string; conversationId: string; visibleWhere: Record<string, unknown> },
): Promise<{ parent: ThreadRef | null; children: ThreadRef[] }> {
  const parentId = await parentOf(prisma, input.workspaceId, input.conversationId)
  const childIds = await childrenOf(prisma, input.workspaceId, input.conversationId)
  const ids = [...(parentId ? [parentId] : []), ...childIds]
  if (ids.length === 0) return { parent: null, children: [] }
  const rows = await prisma.agentConversation.findMany({
    where: { AND: [input.visibleWhere, { id: { in: ids } }] },
    select: { id: true, title: true },
  })
  const statuses = await latestRunStatuses(prisma, rows.map((row) => row.id))
  const ref = (row: { id: string; title: string | null }): ThreadRef => ({ id: row.id, title: row.title?.trim() || "Untitled thread", status: statuses[row.id] ?? null })
  const byId: Record<string, { id: string; title: string | null }> = {}
  for (const row of rows) byId[row.id] = row
  return {
    parent: parentId && byId[parentId] ? ref(byId[parentId]) : null,
    children: childIds.filter((id) => byId[id]).map((id) => ref(byId[id])),
  }
}

/** For a page of conversations: whether each was spawned by another thread, and how many threads it spawned. Counts only, no titles. */
export async function lineageSummaries(db: Db, workspaceId: string, ids: string[]): Promise<Record<string, { hasParent: boolean; childCount: number }>> {
  const out: Record<string, { hasParent: boolean; childCount: number }> = {}
  for (const id of ids) out[id] = { hasParent: false, childCount: 0 }
  if (ids.length === 0) return out
  const asChild = await db.entityLink.findMany({ where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, toId: { in: ids } }, select: { toId: true } })
  for (const row of asChild) if (out[row.toId]) out[row.toId].hasParent = true
  const asParent = await db.entityLink.findMany({ where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, fromId: { in: ids } }, select: { fromId: true }, take: READ_CAP * 5 })
  for (const row of asParent) if (out[row.fromId]) out[row.fromId].childCount += 1
  return out
}

/**
 * For a page of visible conversations: child id to parent id, ONLY when the parent is also in `ids`.
 * Restricting `fromId` to the caller's already-authorized list ensures an inaccessible (e.g. another user's private)
 * parent conversation UUID is never returned to the client; the chat list only nests when both rows are present anyway.
 */
export async function parentIdsOf(db: Db, workspaceId: string, ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  if (ids.length === 0) return out
  const visible = new Set(ids)
  const rows = await db.entityLink.findMany({
    where: { workspaceId, linkType: AGENT_THREAD_SPAWNED_LINK_TYPE, toId: { in: ids }, fromId: { in: ids } },
    select: { fromId: true, toId: true },
    take: READ_CAP * 5,
  })
  for (const row of rows) {
    if (visible.has(row.fromId) && visible.has(row.toId)) out[row.toId] = row.fromId
  }
  return out
}
