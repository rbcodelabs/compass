/**
 * The thread that started this conversation and the threads it started (start_agent_thread), for the chat's lineage strip. Same access
 * check as the chat's other reads: a conversation the caller cannot open is a 404 so existence is not leaked, and a parent or child the
 * caller cannot open is left out rather than named.
 */
import { z } from "zod"

import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import { resolveConversationAccess } from "@/lib/agent-conversation-access"
import { visibleLineage } from "@/lib/links/thread-links"

const uuid = z.string().uuid()

export async function GET(request: Request, { params }: { params: Promise<{ conversationId: string }> }) {
  const session = await auth()
  if (!session?.user?.id) return new Response("Unauthorized", { status: 401 })

  const workspaceId = new URL(request.url).searchParams.get("workspaceId")
  if (!workspaceId || !uuid.safeParse(workspaceId).success) return new Response("Workspace required", { status: 400 })

  const { conversationId } = await params
  if (!uuid.safeParse(conversationId).success) return new Response("Not found", { status: 404 })

  const prisma = getPrisma()
  const userId = session.user.id
  const access = await resolveConversationAccess(prisma, { conversationId, workspaceId, userId })
  if (!access) return new Response("Not found", { status: 404 })

  const lineage = await visibleLineage(prisma, { workspaceId, userId, conversationId })
  return Response.json(lineage)
}
