import type { SandboxProvider } from "@/lib/sandbox-provider"
import { createDockerSandboxProvider } from "@/lib/sandbox-provider-docker"
import { vercelSandboxProvider } from "@/lib/sandbox-provider-vercel"

export type SandboxProviderId = "vercel" | "docker"

/**
 * Which sandbox substrate runs agents: `AGENT_SANDBOX_PROVIDER`, `vercel` by default, or `docker` (a local container runtime, for self-hosted deployments). This is the single place a
 * second provider is registered, so adding one means adding its id here and a branch in `getSandboxProvider`. An unknown value is an error,
 * not a silent fallback: running agents on the wrong substrate is worse than not running them.
 */
export function sandboxProviderId(env: NodeJS.ProcessEnv = process.env): SandboxProviderId {
  const raw = env.AGENT_SANDBOX_PROVIDER?.trim().toLowerCase()
  if (!raw || raw === "vercel") return "vercel"
  if (raw === "docker") return "docker"
  throw new Error(`Unknown AGENT_SANDBOX_PROVIDER "${env.AGENT_SANDBOX_PROVIDER}" (expected "vercel" or "docker")`)
}

export function getSandboxProvider(env: NodeJS.ProcessEnv = process.env): SandboxProvider {
  // The docker provider is built per call so its settings are read live, like the choice itself.
  return sandboxProviderId(env) === "docker" ? createDockerSandboxProvider({ env }) : vercelSandboxProvider
}

/**
 * The origin a sandbox should use to call back into Compass (events, heartbeat, MCP). On Vercel that is the origin the request arrived on, unchanged.
 * A docker/podman sandbox often cannot reach the host's own LAN address (rootless networking refuses connections from a container to its host's
 * external IP), so the operator can name the address the containers CAN use with `AGENT_SANDBOX_DOCKER_APP_URL`, for example
 * `http://host.containers.internal:3180` on Podman. Only honoured when the docker provider is selected.
 */
export function sandboxAppOrigin(defaultOrigin: string, env: NodeJS.ProcessEnv = process.env): string {
  if (sandboxProviderId(env) !== "docker") return defaultOrigin
  const raw = env.AGENT_SANDBOX_DOCKER_APP_URL?.trim()
  if (!raw) return defaultOrigin
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error("AGENT_SANDBOX_DOCKER_APP_URL is not a valid URL")
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("AGENT_SANDBOX_DOCKER_APP_URL must be an http(s) origin without credentials")
  }
  return url.origin
}
