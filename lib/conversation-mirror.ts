/**
 * The Discussion `Comment` tables are mirrored into `AgentConversation` / `AgentMessage`
 * (OPP-67 / SOL-117). The bridge is id equality: for a root comment, comment id == conversation id
 * == root message id; for a reply, comment id == message id. The one exception is ARTIFACT comments:
 * every comment on an artifact (root or reply) is a message in the artifact's single shared revision
 * conversation (`lib/artifact-revision-conversation.ts`), so only message ids equal comment ids there.
 * This module is the single owner of
 * every mirror write so the create path, the repair path and the backfill cannot drift:
 *
 *  - `mirrorCommentThread` is the one place a thread is promoted (conversation upsert, message
 *    upserts, the conversation link). The backfill and `ensureConversationForComment` both call it.
 *  - `ensureConversationForComment` repairs or creates the mirror for one comment's thread. It is
 *    idempotent and returns the same ids every time.
 *  - `mirrorCommentAfterCommit` is the dual-write hook. It runs after the comment transaction has
 *    committed (never inside it: a swallowed statement error inside a Postgres transaction poisons
 *    the transaction), on the global client, and logs instead of throwing. It writes only the new
 *    comment's message, and never lowers `updatedAt` or overwrites a newer summary that a panel
 *    message or an agent run set.
 *  - `removeCommentMirror` follows a legacy hard delete of comments so no ghost conversation (and no
 *    deleted text) is left behind.
 *
 * NAMED EXCEPTION TO "NO HARD DELETE" (Rick's rule, design section 10). The PURGE branch of
 * `removeCommentMirror` hard-deletes a conversation, but only when every row in it is a mirror of a
 * comment that the legacy API has itself just hard-deleted, so there is no user content to lose.
 * Archiving such a mirror would keep the deleted text readable, which is worse. It is a data-hygiene
 * path for three callers ONLY: legacy comment deletes; the compensating delete in lib/comment-target-tasks.ts that withdraws a
 * comment whose task could not be created (the comment is deleted first; only then is its mirror removed); and the
 * create-vs-delete undo inside `ensureConversationForComment`, which runs when a comment (or its root) vanishes while the mirror
 * was being written. That last one is reached from the dual-write hook AND from the read-path repair in
 * lib/conversation-locate.ts (GET /api/agent/conversations/locate), so a plain read can trigger a purge, and only ever of rows
 * that same call just wrote for a comment that no longer exists. It must never be reused by the new-model Delete/Archive
 * action (slice S2), which archives. Anything that is not a pure mirror is archived here too, with
 * its title and summary blanked so the deleted comment's text is not visible on the row.
 *
 * `editedAt` follows CONTENT, never `Comment.updatedAt`: resolving or reopening a thread bumps the root comment's updatedAt
 * (that is the only resolve time `Comment` has), so deriving "edited" from it marked every resolved root as edited. A repair
 * leaves a message's `editedAt` alone while the text is unchanged, stamps the comment's updatedAt when the text differs from
 * what the message holds, and creates a ROOT message unedited (a root's updatedAt cannot tell an edit from a resolve).
 *
 * S1 NOTE: an edit made through the conversation surface must write BOTH the `Comment` row and the
 * `AgentMessage` row. This module treats the Comment as the source of truth for comment-origin
 * messages, so a later repair or backfill (`mirrorCommentThread`) overwrites the message content
 * from the Comment and would silently clobber an edit that only touched the message.
 *
 * No schema change: the columns this writes were added by migration 125, and there are no foreign
 * keys (`relationMode = "prisma"`), so every delete here is explicit.
 */

import getPrisma from "@/lib/db"
import type { AppPrismaClient, AppTransactionClient } from "@/lib/db"
import { deriveConversationSummary } from "@/lib/agent-card-derive"
import { isMissingTable, pages } from "@/lib/batched-delete"
import { runAfterCommit } from "@/lib/following-commit"
import { ARTIFACT_REVISION_TITLE_PREFIX, artifactRevisionConversationId } from "@/lib/artifact-revision-conversation"

// lib/comments.ts (loaded almost everywhere) imports this module, so the heavier dependencies (the link
// service and the conversation-link recorder) are imported lazily, only on the paths that need them.

async function tolerateMissingTable<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (isMissingTable(error)) return fallback
    throw error
  }
}

/** The one `messageKind` every comment-origin mirror message carries (readers also accept null and the older "MESSAGE"). */
export const COMMENT_MIRROR_MESSAGE_KIND = "COMMENT"
export const PLAN_PROPOSAL_MESSAGE_KIND = "PLAN_PROPOSAL"
/** Neutral title for an archived conversation whose source comment was deleted. */
export const ARCHIVED_MIRROR_TITLE = "Archived conversation"

export function commentMirrorMessageKind(isPlanProposal: boolean): string {
  return isPlanProposal ? PLAN_PROPOSAL_MESSAGE_KIND : COMMENT_MIRROR_MESSAGE_KIND
}

export function deriveConversationTitleFromComment(body: string): string {
  const firstLine =
    body
      .split("\n")
      .map((line) => line.replace(/^[#*>\-\s]+/, "").trim())
      .find(Boolean) ?? "Discussion thread"
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine
}

/** The most replies one read-path repair (locate) will write for a thread, plus the requested comment if it lies beyond the cap. */
export const LOCATE_REPAIR_REPLY_CAP = 100

/** The `Comment` columns the mirror reads; `solutionPlanProposal` is optional so plain rows work too. */
export type MirrorSourceComment = {
  id: string
  workspaceId: string
  targetType: string
  targetId: string
  parentId: string | null
  body: string
  status: string
  authorId: string | null
  authorName: string
  authorType: string
  source: string | null
  createdAt: Date
  updatedAt: Date
  solutionPlanProposal?: { commentId: string } | null
}

/**
 * Promotes one thread (a root and its replies) into a conversation plus messages, upserting by the
 * comment ids. Safe to repeat. Returns what it wrote.
 *
 * With `onlyCommentId` (the create path) only that comment's message is written, and an existing
 * conversation keeps its `updatedAt` and summary unless this comment is newer, so a panel message or
 * agent run that landed in the meantime is never overwritten. Without it (backfill, repair) the whole
 * thread is rewritten from the comments.
 */
export async function mirrorCommentThread(
  prisma: AppPrismaClient,
  thread: { root: MirrorSourceComment; replies: MirrorSourceComment[]; ownerUserId: string; onlyCommentId?: string; createOnly?: boolean },
): Promise<{ messagesPromoted: number; linkCreated: boolean }> {
  const { root, replies, ownerUserId, onlyCommentId, createOnly } = thread
  const allMessages = [root, ...replies]
  const lastMessage = allMessages[allMessages.length - 1]!
  // Thread activity is when somebody last SAID something, not when text was last edited: a comment's updatedAt moves on
  // an edit (and on resolve), and letting that reach the conversation would reorder every list after a repair.
  const threadUpdatedAt = allMessages.reduce((latest, item) => (item.createdAt > latest ? item.createdAt : latest), root.createdAt)
  const title = deriveConversationTitleFromComment(root.body)
  const status = root.status === "RESOLVED" ? "RESOLVED" : "OPEN"
  // `Comment` has no resolve timestamp; the resolve bumps the root's updatedAt, which is the best real time available.
  const resolvedAt = status === "RESOLVED" ? root.updatedAt : null
  const createHeader = (summary: string, updatedAt: Date) => ({
    id: root.id,
    workspaceId: root.workspaceId,
    userId: ownerUserId,
    title,
    summary,
    targetType: root.targetType,
    targetId: root.targetId,
    visibility: "WORKSPACE",
    status,
    agentMode: "MENTION_ONLY",
    source: root.source ?? "BROWSER",
    resolvedAt,
    resolvedById: null,
    createdAt: root.createdAt,
    updatedAt,
  })

  const items = onlyCommentId ? allMessages.filter((item) => item.id === onlyCommentId) : allMessages
  if (createOnly) {
    // Read-path repair (locate, TASK-195 S3): insert the header only if it is absent and never touch an existing one, so a
    // writer that created the conversation a moment ago keeps its newer updatedAt, status and summary. Nothing here updates.
    await prisma.agentConversation.createMany({
      data: [createHeader(deriveConversationSummary(lastMessage.body) ?? title.slice(0, 140), threadUpdatedAt)],
      skipDuplicates: true,
    })
  } else if (onlyCommentId) {
    const target = items[0]
    const existing = await prisma.agentConversation.findUnique({ where: { id: root.id }, select: { updatedAt: true } })
    const targetSummary = deriveConversationSummary(target?.body ?? "") ?? title.slice(0, 140)
    const newer = Boolean(target && existing && target.createdAt > existing.updatedAt)
    // The updatedAt write extension bumps `updatedAt` to now on any upsert/update that omits it, so an "empty" update
    // would silently reorder the conversation. Write only when there is something to change, and always say updatedAt.
    if (!existing) {
      // Create-only, never an upsert: between the read above and this write a panel message or an agent run may have created
      // the conversation, and an upsert's update branch would lower its updatedAt and summary. If it exists now, leave it.
      await prisma.agentConversation.createMany({
        data: [createHeader(deriveConversationSummary(lastMessage.body) ?? title.slice(0, 140), threadUpdatedAt)],
        skipDuplicates: true,
      })
    } else if (newer && target) {
      // Conditional on the stored updatedAt still being older than this comment: a newer panel message that landed after the
      // read keeps its updatedAt and summary (the write then matches no row).
      await prisma.agentConversation.updateMany({
        where: { id: root.id, updatedAt: { lt: target.createdAt } },
        data: { summary: targetSummary, updatedAt: target.createdAt },
      })
    }
  } else {
    const summary = deriveConversationSummary(lastMessage.body) ?? title.slice(0, 140)
    await prisma.agentConversation.upsert({
      where: { id: root.id },
      create: createHeader(summary, threadUpdatedAt),
      // Reopening clears the resolve markers; a resolved thread keeps whatever resolve time is already stored.
      update: { status, summary, updatedAt: threadUpdatedAt, ...(status === "OPEN" ? { resolvedAt: null, resolvedById: null } : {}) },
    })
    if (status === "RESOLVED") {
      // updatedAt is restated: the write extension would otherwise bump it to now.
      await prisma.agentConversation.updateMany({ where: { id: root.id, resolvedAt: null }, data: { resolvedAt, updatedAt: threadUpdatedAt } })
    }
  }

  const existingMessages = new Map(
    (await prisma.agentMessage.findMany({ where: { id: { in: items.map((item) => item.id) } }, select: { id: true, content: true } })).map((row) => [row.id, row]),
  )
  let messagesPromoted = 0
  for (const item of items) {
    const isAssistant = item.authorType === "AGENT" || item.authorType === "AI"
    const role = isAssistant ? "assistant" : "user"
    const messageKind = commentMirrorMessageKind(Boolean(item.solutionPlanProposal))
    const stored = existingMessages.get(item.id)
    const touched = item.updatedAt > item.createdAt
    // Content, not updatedAt (see the module header): a root created here has no edit evidence; a reply's updatedAt only moves on an edit.
    const createdEditedAt = item.id !== root.id && touched ? item.updatedAt : null
    // Unchanged text leaves the stored editedAt alone (the key is omitted); changed text is an edit as of the comment's last update.
    const editedUpdate = stored && stored.content !== item.body ? { editedAt: touched ? item.updatedAt : new Date() } : {}
    await prisma.agentMessage.upsert({
      where: { id: item.id },
      create: {
        id: item.id,
        conversationId: root.id,
        role,
        content: item.body,
        authorUserId: item.authorId,
        authorName: item.authorName,
        authorType: item.authorType ?? (isAssistant ? "AGENT" : "HUMAN"),
        messageKind,
        editedAt: createdEditedAt,
        createdAt: item.createdAt,
      },
      // The kind is rewritten too so a row dual-written as "MESSAGE" converges on the shared value.
      update: { content: item.body, messageKind, ...editedUpdate },
    })
    messagesPromoted++
  }

  let linkCreated = false
  const { isConversationLinkTarget, recordConversationLink } = await import("@/lib/links/conversation-links")
  if (isConversationLinkTarget(root.targetType)) {
    try {
      linkCreated =
        (await recordConversationLink(prisma, {
          conversationId: root.id,
          workspaceId: root.workspaceId,
          entityType: root.targetType,
          entityId: root.targetId,
          kind: "MENTIONS",
        })) === "created"
    } catch {
      // Best-effort if the target entity was deleted.
    }
  }
  return { messagesPromoted, linkCreated }
}

/**
 * Creates or repairs the mirror for the thread containing `commentId`. Idempotent: the ids are the
 * comment ids, so a second call returns the same pair and writes no new rows. Returns null when the
 * comment (or, for a reply, its root) no longer exists, or when no member can own the conversation.
 * `scope: "comment"` is the create path (see `mirrorCommentThread`); `scope: "create-only"` is the read-path repair (whole thread, header inserted only if absent, never updated); the default rewrites the thread.
 */
export async function ensureConversationForComment(
  prisma: AppPrismaClient,
  commentId: string,
  options: { fallbackUserId?: string; scope?: "thread" | "comment" | "create-only" } = {},
): Promise<{ conversationId: string; messageId: string } | null> {
  const include = { solutionPlanProposal: { select: { commentId: true } } }
  const comment = await prisma.comment.findUnique({ where: { id: commentId }, include })
  if (!comment) return null
  const root = comment.parentId ? await prisma.comment.findUnique({ where: { id: comment.parentId }, include }) : comment
  if (!root) return null

  // Every ARTIFACT comment, root or reply, lives in the artifact's ONE shared revision conversation, never in a
  // conversation of its own (lib/artifact-revision-conversation.ts). This is the single choke point for the create path,
  // the locate repair and anything else that calls here, so none of them can re-create a per-comment artifact conversation.
  if (root.targetType === "ARTIFACT") return ensureArtifactRevisionMessage(prisma, comment, root, options)

  let ownerUserId = root.authorId ?? options.fallbackUserId ?? null
  if (!ownerUserId) {
    const member = await prisma.workspaceMember.findFirst({ where: { workspaceId: root.workspaceId }, select: { userId: true } })
    ownerUserId = member?.userId ?? null
  }
  if (!ownerUserId) return null

  // The read-path repair is reachable by any workspace member through a GET, so it is bounded: the first replies up to the cap,
  // plus the comment that was asked for. (The create path and the backfill read the whole thread, as before.)
  const bounded = options.scope === "create-only"
  const replies = await prisma.comment.findMany({
    where: { parentId: root.id },
    include,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    ...(bounded ? { take: LOCATE_REPAIR_REPLY_CAP } : {}),
  })
  if (bounded && comment.id !== root.id && !replies.some((reply) => reply.id === comment.id)) replies.push(comment)
  await mirrorCommentThread(prisma, { root, replies, ownerUserId, ...(options.scope === "comment" ? { onlyCommentId: comment.id } : {}), ...(options.scope === "create-only" ? { createOnly: true } : {}) })

  // Create-vs-delete race: if the comment (or its root) was deleted while we wrote, undo what we wrote so no ghost remains.
  const rootStillThere = await prisma.comment.findUnique({ where: { id: root.id }, select: { id: true } })
  if (!rootStillThere) {
    await removeCommentMirror(prisma, { conversationId: root.id, commentIds: [root.id, ...replies.map((reply) => reply.id)], threadDeleted: true })
    return null
  }
  if (comment.id !== root.id && !(await prisma.comment.findUnique({ where: { id: comment.id }, select: { id: true } }))) {
    await removeCommentMirror(prisma, { conversationId: root.id, commentIds: [comment.id], threadDeleted: false })
    return null
  }
  return { conversationId: root.id, messageId: comment.id }
}

/**
 * Writes an ARTIFACT comment's message into the artifact's shared revision conversation (id from
 * `artifactRevisionConversationId`), creating the header if absent. The message id is the comment id, so edits made through
 * `updateCommentBody` still find it. Scope "comment" writes only that comment; otherwise the thread (bounded for the read-path
 * repair). An existing header is only ever moved forward in time, never overwritten with an older summary.
 */
async function ensureArtifactRevisionMessage(
  prisma: AppPrismaClient,
  comment: MirrorSourceComment,
  root: MirrorSourceComment,
  options: { fallbackUserId?: string; scope?: "thread" | "comment" | "create-only" },
): Promise<{ conversationId: string; messageId: string } | null> {
  let ownerUserId = root.authorId ?? options.fallbackUserId ?? null
  if (!ownerUserId) {
    const member = await prisma.workspaceMember.findFirst({ where: { workspaceId: root.workspaceId }, select: { userId: true } })
    ownerUserId = member?.userId ?? null
  }
  if (!ownerUserId) return null

  const conversationId = artifactRevisionConversationId(root.workspaceId, root.targetId)
  let items: MirrorSourceComment[] = [comment]
  if (options.scope !== "comment") {
    const replies = await prisma.comment.findMany({
      where: { parentId: root.id },
      include: { solutionPlanProposal: { select: { commentId: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      ...(options.scope === "create-only" ? { take: LOCATE_REPAIR_REPLY_CAP } : {}),
    })
    items = [root, ...replies]
    if (!items.some((item) => item.id === comment.id)) items.push(comment)
  }
  const newest = items.reduce((latest, item) => (item.createdAt > latest.createdAt ? item : latest), items[0]!)
  const summary = deriveConversationSummary(newest.body) ?? deriveConversationTitleFromComment(root.body).slice(0, 140)

  await prisma.agentConversation.createMany({
    data: [{
      id: conversationId,
      workspaceId: root.workspaceId,
      userId: ownerUserId,
      title: ARTIFACT_REVISION_TITLE_PREFIX,
      summary,
      targetType: "ARTIFACT",
      targetId: root.targetId,
      visibility: "WORKSPACE",
      status: "OPEN",
      agentMode: "MENTION_ONLY",
      source: root.source ?? "BROWSER",
      createdAt: root.createdAt,
      updatedAt: newest.createdAt,
    }],
    skipDuplicates: true,
  })
  if (options.scope !== "create-only") {
    // Conditional on the stored updatedAt still being older, so a newer message or run keeps its time and summary.
    await prisma.agentConversation.updateMany({ where: { id: conversationId, updatedAt: { lt: newest.createdAt } }, data: { summary, updatedAt: newest.createdAt } })
  }
  for (const item of items) {
    const isAssistant = item.authorType === "AGENT" || item.authorType === "AI"
    await prisma.agentMessage.upsert({
      where: { id: item.id },
      create: {
        id: item.id,
        conversationId,
        role: isAssistant ? "assistant" : "user",
        content: item.body,
        authorUserId: item.authorId,
        authorName: item.authorName,
        authorType: item.authorType ?? (isAssistant ? "AGENT" : "HUMAN"),
        messageKind: commentMirrorMessageKind(Boolean(item.solutionPlanProposal)),
        createdAt: item.createdAt,
      },
      update: { content: item.body },
    })
  }

  // Create-vs-delete race: a comment deleted while we wrote leaves no ghost message. The shared conversation itself stays.
  const written = await prisma.comment.findMany({ where: { id: { in: items.map((item) => item.id) } }, select: { id: true } })
  const alive = new Set(written.map((row) => row.id))
  const gone = items.filter((item) => !alive.has(item.id)).map((item) => item.id)
  if (gone.length) await prisma.agentMessage.deleteMany({ where: { id: { in: gone }, conversationId } })
  return alive.has(comment.id) ? { conversationId, messageId: comment.id } : null
}

/**
 * Dual-write hook for a comment that has just committed. Never throws: the comment is the source of
 * truth and a missing mirror is repaired on demand by `ensureConversationForComment`. Queues until the
 * outer transaction commits when called inside `withFollowingCommit`.
 */
export async function mirrorCommentAfterCommit(commentId: string): Promise<void> {
  await runAfterCommit(async () => {
    try {
      await ensureConversationForComment(getPrisma(), commentId, { scope: "comment" })
    } catch (error) {
      console.error("[conversation-mirror] dual-write failed", error)
    }
  })
}

export type RemoveCommentMirrorInput = {
  /** The root comment id, which is also the conversation id. */
  conversationId: string
  /** Every comment id that was deleted (the root's and its replies', or just a reply's). */
  commentIds: string[]
  /** True when the root comment itself was deleted. */
  threadDeleted: boolean
}

const MESSAGE_PAGE = 500

async function deleteMirrorMessages(db: AppTransactionClient, conversationId: string, ids: string[]): Promise<string[]> {
  const authorIds: string[] = []
  for (const page of pages(ids, MESSAGE_PAGE)) {
    const rows = await db.agentMessage.findMany({ where: { conversationId, id: { in: page } }, select: { authorUserId: true } })
    for (const row of rows) if (row.authorUserId) authorIds.push(row.authorUserId)
    await db.agentMessage.deleteMany({ where: { conversationId, id: { in: page } } })
  }
  return authorIds
}

function isRetryable(error: unknown): boolean {
  const value = error as { code?: string; meta?: { code?: string }; message?: string }
  return value.code === "P2034" || value.code === "40001" || value.meta?.code === "40001" || /OC00\d|serialization/i.test(value.message ?? "")
}

type CounterDb = AppPrismaClient | AppTransactionClient
/** Tables that may not be migrated on every deployment. Each counts rows of one kind that are not a comment mirror. */
const OPTIONAL_COUNTERS: Array<[string, (db: CounterDb, conversationId: string, mirrorUsers: string[]) => Promise<number>]> = [
  ["agentRun", (db, id) => db.agentRun.count({ where: { conversationId: id } })],
  ["agentChildRun", (db, id) => db.agentChildRun.count({ where: { conversationId: id } })],
  ["agentInboxItem", (db, id) => db.agentInboxItem.count({ where: { conversationId: id } })],
  ["agentScheduledWakeup", (db, id) => db.agentScheduledWakeup.count({ where: { conversationId: id } })],
  ["agentConversationParticipant", (db, id, users) => db.agentConversationParticipant.count({ where: { conversationId: id, userId: { notIn: users } } })],
  ["agentConversationReview", (db, id) => db.agentConversationReview.count({ where: { conversationId: id } })],
  ["agentAuditLog", (db, id) => db.agentAuditLog.count({ where: { conversationId: id } })],
  ["agentSession", (db, id) => db.agentSession.count({ where: { conversationId: id } })],
  ["agentWebSearch", (db, id) => db.agentWebSearch.count({ where: { conversationId: id } })],
  ["agentWebFetch", (db, id) => db.agentWebFetch.count({ where: { conversationId: id } })],
]
const NIL_UUID = "00000000-0000-0000-0000-000000000000"

/**
 * Which optional tables exist on this deployment. Probed OUTSIDE the delete transaction because in Postgres a
 * statement that fails on a missing table aborts the whole transaction, so the transaction must never touch one.
 */
async function availableOptionalCounters(prisma: AppPrismaClient): Promise<Set<string>> {
  const available = new Set<string>()
  for (const [name, count] of OPTIONAL_COUNTERS) {
    if ((await tolerateMissingTable(async () => { await count(prisma, NIL_UUID, []); return true }, false))) available.add(name)
  }
  return available
}

/**
 * Anything in the conversation that is not a mirror of a deleted comment: other messages, agent
 * runs, queued work, reviews, audit rows, transcripts, web rows, an interview, a non-comment
 * participant, or an origin link. Optional tables that are not migrated are skipped (`available`).
 */
async function hasNonMirrorContent(
  db: AppTransactionClient,
  conversation: { id: string; userId: string; interviewProcessingJson: string | null },
  commentAuthorIds: string[],
  available: ReadonlySet<string>,
): Promise<boolean> {
  if (conversation.interviewProcessingJson) return true
  const conversationId = conversation.id
  const { countNonMirrorConversationLinks } = await import("@/lib/links/conversation-links")
  const mirrorUsers = [...new Set([conversation.userId, ...commentAuthorIds])]
  if ((await db.agentMessage.count({ where: { conversationId } })) > 0) return true
  for (const [name, count] of OPTIONAL_COUNTERS) {
    if (available.has(name) && (await count(db, conversationId, mirrorUsers)) > 0) return true
  }
  if ((await db.pMInterview.count({ where: { agentConversationId: conversationId } })) > 0) return true
  if ((await db.apiKey.count({ where: { scopeConversationId: conversationId } })) > 0) return true
  // The mirror's own CONVERSATION_MENTIONS link is not content; any other link (task origin, CREATED) is.
  return (await countNonMirrorConversationLinks(db, conversationId)) > 0
}

/**
 * Removes the mirror of deleted comments.
 *
 * The deleted comments' own messages always go. For a reply delete the conversation's summary and
 * updatedAt are recomputed from the latest remaining message so the deleted text is not left in the
 * list. For a root delete, in ONE RepeatableRead transaction (so a panel message posted meanwhile is
 * either counted or conflicts and retries, never destroyed): if the conversation holds anything that is
 * not a mirror of a deleted comment it is ARCHIVED with a neutral title and no summary; otherwise it is
 * purged (the named hard-delete exception in the module header).
 */
export async function removeCommentMirror(prisma: AppPrismaClient, input: RemoveCommentMirrorInput): Promise<void> {
  const { conversationId, commentIds, threadDeleted } = input
  const ids = [...new Set(commentIds)]

  // An ARTIFACT comment's message sits in the artifact's shared revision conversation, not in `conversationId`
  // (the comment's own root id). Drop those messages too and refresh that conversation's summary; the shared conversation
  // itself is never deleted here.
  for (const page of pages(ids, MESSAGE_PAGE)) {
    const strays = await prisma.agentMessage.findMany({ where: { id: { in: page }, conversationId: { not: conversationId } }, select: { id: true, conversationId: true } })
    for (const sharedId of new Set(strays.map((row) => row.conversationId))) {
      await prisma.agentMessage.deleteMany({ where: { conversationId: sharedId, id: { in: strays.filter((row) => row.conversationId === sharedId).map((row) => row.id) } } })
      const [latest, shared] = await Promise.all([
        prisma.agentMessage.findFirst({ where: { conversationId: sharedId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { content: true } }),
        prisma.agentConversation.findUnique({ where: { id: sharedId }, select: { updatedAt: true } }),
      ])
      // updatedAt is restated: the write extension would otherwise bump it to now.
      if (shared) await prisma.agentConversation.updateMany({ where: { id: sharedId }, data: { summary: latest ? deriveConversationSummary(latest.content) ?? null : null, updatedAt: shared.updatedAt } })
    }
  }

  if (!threadDeleted) {
    await deleteMirrorMessages(prisma, conversationId, ids)
    const latest = await prisma.agentMessage.findFirst({
      where: { conversationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { content: true, createdAt: true },
    })
    if (!latest) return
    // Activity time, not edit time (see mirrorCommentThread).
    const updatedAt = latest.createdAt
    await prisma.agentConversation.updateMany({
      where: { id: conversationId },
      data: { summary: deriveConversationSummary(latest.content) ?? null, updatedAt },
    })
    return
  }

  const available = await availableOptionalCounters(prisma)
  for (let attempt = 0; ; attempt += 1) {
    try {
      await prisma.$transaction((tx) => removeDeletedThread(tx, conversationId, ids, available), { isolationLevel: "RepeatableRead" })
      return
    } catch (error) {
      if (!isRetryable(error) || attempt >= 2) throw error
    }
  }
}

async function removeDeletedThread(tx: AppTransactionClient, conversationId: string, ids: string[], available: ReadonlySet<string>): Promise<void> {
  const conversation = await tx.agentConversation.findUnique({
    where: { id: conversationId },
    select: { id: true, userId: true, interviewProcessingJson: true, updatedAt: true, archivedAt: true },
  })
  if (!conversation) {
    await deleteMirrorMessages(tx, conversationId, ids)
    return
  }
  // Write the conversation row first: a concurrent turn also writes it, so the two conflict under RepeatableRead and one retries.
  await tx.agentConversation.updateMany({ where: { id: conversationId }, data: { updatedAt: conversation.updatedAt } })
  const authorIds = await deleteMirrorMessages(tx, conversationId, ids)

  if (await hasNonMirrorContent(tx, conversation, authorIds, available)) {
    await tx.agentConversation.updateMany({
      where: { id: conversationId },
      data: { archivedAt: conversation.archivedAt ?? new Date(), title: ARCHIVED_MIRROR_TITLE, summary: null, updatedAt: conversation.updatedAt },
    })
    return
  }
  // Pure mirror: hard delete, children first (no FKs). See the named exception in the module header.
  const { deleteLinksForEntity } = await import("@/lib/links/service")
  if (available.has("agentConversationParticipant")) await tx.agentConversationParticipant.deleteMany({ where: { conversationId } })
  await deleteLinksForEntity(tx, "AGENT_CONVERSATION", [conversationId])
  await tx.agentConversation.deleteMany({ where: { id: conversationId } })
}

/** After-commit wrapper for `removeCommentMirror`: logs and swallows, so a mirror failure never fails the delete. */
export async function removeCommentMirrorAfterCommit(input: RemoveCommentMirrorInput): Promise<void> {
  await runAfterCommit(async () => {
    try {
      await removeCommentMirror(getPrisma(), input)
    } catch (error) {
      console.error("[conversation-mirror] mirror removal failed", error)
    }
  })
}
