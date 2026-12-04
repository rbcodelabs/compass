/**
 * Feedback that arrives while an artifact's revision run is working waits in the conversation (the turn is a 409 and the
 * comment mirror is just a message). When that run succeeds, this starts ONE follow-up run that addresses everything that
 * arrived meanwhile together, instead of N runs that could contradict each other.
 *
 * "Arrived meanwhile" = user messages created after the finished run was created. The message that started the run was
 * saved before the run row, so it is never counted, and the follow-up run's own prompt message predates its run row, so
 * this cannot loop. Only messages that invoke the agent count (MENTION_ONLY conversations ignore plain chatter).
 */
import type { AppPrismaClient } from "@/lib/db"
import { artifactRevisionConversationId } from "@/lib/artifact-revision-conversation"
import { messageMentionsAgent, normalizeAgentParticipationMode } from "@/lib/agent-participation-mode"
import { plainTextOf } from "@/lib/comment-mentions"

type FinishedRun = { id: string; conversationId: string; workspaceId: string; userId: string; agentId: string | null; model?: string | null }
type StartContinuation = (input: {
  conversationId: string
  workspaceId: string
  userId: string
  message: string
  preferredAgentId?: string | null
  preferredModel?: string | null
  deferLaunch?: boolean
}) => Promise<{ status: string }>

export function buildRevisionQueuePrompt(items: { author: string; text: string }[]): string {
  return [
    `${items.length} piece${items.length === 1 ? "" : "s"} of feedback arrived on this artifact while you were working.`,
    "Read all of it together, reconcile anything that conflicts (say which way you went), and make one coherent revision:",
    ...items.map((item, i) => `${i + 1}. ${item.author}: ${item.text}`),
  ].join("\n")
}

export async function drainArtifactRevisionQueue(
  prisma: AppPrismaClient,
  run: FinishedRun,
  start?: StartContinuation,
): Promise<{ started: boolean; pending: number }> {
  const conversation = await prisma.agentConversation.findUnique({
    where: { id: run.conversationId },
    select: { targetType: true, targetId: true, agentMode: true, archivedAt: true },
  })
  if (conversation?.targetType !== "ARTIFACT" || !conversation.targetId) return { started: false, pending: 0 }
  if (conversation.archivedAt) return { started: false, pending: 0 }
  if (run.conversationId !== artifactRevisionConversationId(run.workspaceId, conversation.targetId)) return { started: false, pending: 0 }

  const finished = await prisma.agentRun.findUnique({ where: { id: run.id }, select: { createdAt: true } })
  if (!finished) return { started: false, pending: 0 }

  const mode = normalizeAgentParticipationMode(conversation.agentMode, "MENTION_ONLY")
  if (mode === "NONE") return { started: false, pending: 0 }
  const messages = await prisma.agentMessage.findMany({
    where: { conversationId: run.conversationId, role: "user", createdAt: { gt: finished.createdAt } },
    orderBy: { createdAt: "asc" },
    select: { content: true, authorName: true },
  })
  const pending = messages.filter((m) => mode === "AUTO" || messageMentionsAgent(m.content))
  if (pending.length === 0) return { started: false, pending: 0 }

  const startRun = start ?? (await import("@/lib/agent-continuation-run")).startConversationContinuationRun
  const outcome = await startRun({
    conversationId: run.conversationId,
    workspaceId: run.workspaceId,
    userId: run.userId,
    message: buildRevisionQueuePrompt(pending.map((m) => ({ author: m.authorName ?? "Someone", text: plainTextOf(m.content) }))),
    preferredAgentId: run.agentId,
    ...(run.model ? { preferredModel: run.model } : {}),
    deferLaunch: true,
  })
  return { started: outcome.status === "started", pending: pending.length }
}
