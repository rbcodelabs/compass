/**
 * Live preview of the app the agent started in this conversation's sandbox.
 *
 *   GET  ?workspaceId=  -> { enabled, sandbox: null | { class, running }, ports: number[] }
 *   POST ?workspaceId=  { port } -> { url, expiresAt }   a signed link on the preview host
 *
 * Off by default: `enabled: false` (GET) and 404 (POST) unless LIVE_PREVIEW_ENABLED=1 and the preview domain and secret are configured
 * (lib/live-preview.ts). Even then the answer for a conversation whose sandbox cannot expose a port (no `exposePort`, see
 * lib/sandbox-port-tunnel.ts) is the same as "no sandbox", so the pane stays hidden.
 *
 * Same access rule as the chat's other reads: anyone who can see the conversation (owner or participant) can open its preview; everyone
 * else, and an unknown id, gets 404 so existence is not leaked. Looking never wakes a suspended sandbox, and neither does minting.
 *
 * The link is a bearer URL minted for a service that is not part of this route; see lib/preview-ticket.ts.
 */
import { z } from "zod"

import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import { resolveConversationAccess } from "@/lib/agent-conversation-access"
import { findConversationSandbox, listListeningPorts, livePreviewConfig, livePreviewUrl, sandboxCanPreview } from "@/lib/live-preview"
import { getSandboxProvider } from "@/lib/sandbox-provider-select"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const uuid = z.string().uuid()
const bodySchema = z.object({ port: z.number().int().min(1024).max(65535) })
const noStore = { "cache-control": "private, no-store" }

async function authorize(request: Request, params: Promise<{ conversationId: string }>) {
  const session = await auth()
  if (!session?.user?.id) return { response: new Response("Unauthorized", { status: 401 }) }
  const workspaceId = new URL(request.url).searchParams.get("workspaceId")
  if (!workspaceId || !uuid.safeParse(workspaceId).success) return { response: new Response("Workspace required", { status: 400 }) }
  const { conversationId } = await params
  if (!uuid.safeParse(conversationId).success) return { response: new Response("Not found", { status: 404 }) }
  const access = await resolveConversationAccess(getPrisma(), { conversationId, workspaceId, userId: session.user.id })
  if (!access) return { response: new Response("Not found", { status: 404 }) }
  return { conversationId }
}

/** The conversation's sandbox, but only when it can expose a port: anything else reads as "nothing to preview". */
async function previewableSandbox(conversationId: string) {
  const found = await findConversationSandbox(getSandboxProvider(), conversationId).catch(() => null)
  return found && sandboxCanPreview(found.sandbox) ? found : null
}

export async function GET(request: Request, { params }: { params: Promise<{ conversationId: string }> }) {
  // Off means off before anything else is looked up: no session, database or sandbox call for a deployment without the feature.
  if (!livePreviewConfig()) return Response.json({ enabled: false }, { headers: noStore })
  const checked = await authorize(request, params)
  if (checked.response) return checked.response

  const found = await previewableSandbox(checked.conversationId!)
  if (!found) return Response.json({ enabled: true, sandbox: null, ports: [] }, { headers: noStore })
  const ports = found.running ? await listListeningPorts(found.sandbox) : []
  return Response.json({ enabled: true, sandbox: { class: found.developer ? "developer" : "standard", running: found.running }, ports }, { headers: noStore })
}

export async function POST(request: Request, { params }: { params: Promise<{ conversationId: string }> }) {
  const config = livePreviewConfig()
  if (!config) return new Response("Not found", { status: 404 })
  const checked = await authorize(request, params)
  if (checked.response) return checked.response
  const body = bodySchema.safeParse(await request.json().catch(() => null))
  if (!body.success) return Response.json({ error: "port (1024-65535) is required" }, { status: 400, headers: noStore })

  const found = await previewableSandbox(checked.conversationId!)
  if (!found) return Response.json({ error: "This conversation has no sandbox to preview." }, { status: 409, headers: noStore })
  if (!found.running) return Response.json({ error: "The sandbox is asleep. Send the agent a message to wake it, then start the app." }, { status: 409, headers: noStore })

  // Only a port the agent's app is listening on, never the sandbox's own services (agent HTTP, run channel, egress proxy): those are filtered out of this list.
  if (!(await listListeningPorts(found.sandbox)).includes(body.data.port)) return Response.json({ error: "Nothing is listening on that port." }, { status: 409, headers: noStore })

  const link = livePreviewUrl(config, { conversationId: checked.conversationId!, developer: found.developer, port: body.data.port })
  if (!link) return Response.json({ error: "Could not create a preview link." }, { status: 400, headers: noStore })
  return Response.json(link, { headers: noStore })
}
