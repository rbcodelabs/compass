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
