/**
 * The Compass-app half of the live preview of an app the agent started inside a conversation's sandbox: is it enabled and configured,
 * which sandbox does this conversation have, can that sandbox expose a port, which ports is something listening on, and the signed URL that
 * opens one of them.
 *
 * What this does NOT include: the tunnel server inside a sandbox, and the service that receives a request on `<ticket>.<PREVIEW_DOMAIN>`,
 * opens the ticket and proxies to the sandbox (lib/preview-proxy.ts is the engine for that). Until a deployment runs both, a minted URL leads
 * nowhere, which is why everything here is off unless LIVE_PREVIEW_ENABLED=1 AND the conversation's sandbox implements `exposePort`.
 */

import { agentConversationSandboxName } from "@/lib/agent-runs"
import { PREVIEW_LINK_SECONDS, type LivePreviewConfig } from "@/lib/live-preview-config"
import { previewScheme } from "@/lib/preview-domain"
import { mintPreviewTicket } from "@/lib/preview-ticket"
import { supportsPortTunnel } from "@/lib/sandbox-port-tunnel"
import type { SandboxHandle, SandboxProvider } from "@/lib/sandbox-provider"

/** Ports that are the sandbox's own services (agent HTTP, run channel, egress proxy, ssh), never an app. */
const SANDBOX_OWN_PORTS = new Set([22, 3128, 8080, 9090])

/** Listening TCP ports from `ss -Hltn` output, deduplicated, ascending, unprivileged and not the sandbox's own. */
export function parseListeningPorts(output: string): number[] {
  const ports = new Set<number>()
  for (const line of output.split("\n")) {
    const columns = line.trim().split(/\s+/)
    if (columns[0] !== "LISTEN" || columns.length < 5) continue
    const local = columns[3] ?? ""
    const port = Number(local.slice(local.lastIndexOf(":") + 1))
    if (Number.isInteger(port) && port >= 1024 && port <= 65535 && !SANDBOX_OWN_PORTS.has(port)) ports.add(port)
  }
  return [...ports].sort((a, b) => a - b)
}

/** What is listening inside a running sandbox, seen the way the agent's own processes see it. Empty on any failure. */
export async function listListeningPorts(sandbox: SandboxHandle): Promise<number[]> {
  try {
    const command = await sandbox.runCommand({ cmd: "ss", args: ["-Hltn"], detached: true, timeoutMs: 10_000 })
    let out = ""
    for await (const line of command.logs()) if (line.stream === "stdout") out += line.data
    await command.wait()
    return parseListeningPorts(out)
  } catch {
    return []
  }
}

export type ConversationSandbox = { developer: boolean; sandbox: SandboxHandle; running: boolean }

/**
 * The conversation's reusable sandbox, developer class first. Never wakes one (`resume: false`): looking must not cost a boot.
 * Null when the conversation has none (never ran a shell turn, or it is gone).
 */
export async function findConversationSandbox(provider: SandboxProvider, conversationId: string): Promise<ConversationSandbox | null> {
  for (const developer of [true, false]) {
    try {
      const sandbox = await provider.getByName(agentConversationSandboxName(conversationId, { developer }), { resume: false })
      return { developer, sandbox, running: String(sandbox.status).toUpperCase() === "RUNNING" }
    } catch (error) {
      if (!provider.isNotFound(error)) throw error
    }
  }
  return null
}

/** True when the sandbox can expose a port at all. The pane is hidden, not disabled with an error, when this is false. */
export function sandboxCanPreview(sandbox: SandboxHandle): boolean {
  return supportsPortTunnel(sandbox)
}

export { livePreviewConfig, livePreviewConfigStatus, livePreviewEnabled, PREVIEW_LINK_SECONDS, PREVIEW_TICKET_SECRET_MIN_LENGTH, type LivePreviewConfig, type LivePreviewConfigStatus } from "@/lib/live-preview-config"

/** `<scheme>://<ticket>.<domain>/`, or null when the inputs cannot be encoded. The scheme is https unless the domain is a localhost domain (lib/preview-domain.ts). */
export function livePreviewUrl(config: LivePreviewConfig, input: { conversationId: string; developer: boolean; port: number }, nowMs = Date.now()) {
  const expiresAt = Math.floor(nowMs / 1000) + PREVIEW_LINK_SECONDS
  const label = mintPreviewTicket({ ...input, expiresAt }, config.secret)
  return label ? { url: `${previewScheme(config.domain)}://${label}.${config.domain}/`, expiresAt: expiresAt * 1000 } : null
}
