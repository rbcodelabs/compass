/**
 * Docker-provider-only subscription auth seeding and atomic OAuth refresh sync-back
 * for ACP harnesses (`antigravity`, `opencode-acp`).
 *
 * Security invariants:
 *  - Strictly gated to `AGENT_SANDBOX_PROVIDER=docker` (single-operator homelab trust model).
 *  - Credentials are NEVER baked into container images, committed to git, or logged.
 *  - Each conversation sandbox receives its own isolated HOME/XDG directory; only the
 *    credential file is seeded at turn start (mode 0600).
 *  - On turn completion, if the credential file's SHA-256 changed (OAuth token refresh),
 *    it is written back atomically (lockfile + temp file + rename, mode 0600) to the
 *    host auth directory.
 */

import { createHash, randomBytes } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, closeSync } from "node:fs"
import path from "node:path"
import { ACP_HARNESS_PROFILES, type AcpHarnessId } from "@/lib/agent-acp-profiles"
import { resolveGatewayCredential } from "@/lib/agent-harness"
import type { SandboxHandle } from "@/lib/sandbox-provider"
import { sandboxProviderId } from "@/lib/sandbox-provider-select"

export const DEFAULT_HARNESS_AUTH_DIR = "/var/lib/compass-harness-auth"
const MAX_AUTH_FILE_BYTES = 256 * 1024
const STALE_LOCK_MS = 30_000

export type ResolvedAcpAuth =
  | {
      ok: true
      mode: "subscription"
      seedFile: { path: string; content: Uint8Array }
      seedSha256: string
      hostPath: string
      gatewayApiKey: undefined
    }
  | {
      ok: true
      mode: "gateway"
      seedFile: undefined
      seedSha256: undefined
      hostPath: undefined
      gatewayApiKey: string
    }
  | {
      ok: false
      code: "PROVIDER_UNSUPPORTED" | "AUTH_REQUIRED"
      message: string
    }

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function harnessAuthDir(env: Record<string, string | undefined> = process.env): string {
  return env.AGENT_HARNESS_AUTH_DIR?.trim() || DEFAULT_HARNESS_AUTH_DIR
}

/**
 * Resolves the host credential path safely inside `authRoot`, refusing symlinks or
 * path traversal outside `authRoot`.
 */
export function resolveHostAuthPath(harness: AcpHarnessId, env: Record<string, string | undefined> = process.env): string | null {
  const root = path.resolve(harnessAuthDir(env))
  const rel = ACP_HARNESS_PROFILES[harness].hostAuthRelPath
  const target = path.resolve(root, rel)
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) return null
  return target
}

function readSafeAuthFile(rootDir: string, targetPath: string): Buffer | null {
  try {
    const lst = lstatSync(targetPath)
    if (!lst.isFile() || lst.isSymbolicLink()) return null
    if (lst.size === 0 || lst.size > MAX_AUTH_FILE_BYTES) return null
    const realRoot = realpathSync(rootDir)
    const realTarget = realpathSync(targetPath)
    if (!realTarget.startsWith(`${realRoot}${path.sep}`)) return null
    return readFileSync(realTarget)
  } catch {
    return null
  }
}

export function sandboxAuthPathForHarness(harness: AcpHarnessId): string {
  const profile = ACP_HARNESS_PROFILES[harness]
  return path.posix.join(profile.sandboxStateDir, profile.sandboxAuthRelPath)
}

/**
 * Resolves credentials for an ACP harness run:
 *  - `antigravity`: requires `AGENT_SANDBOX_PROVIDER=docker` and the host OAuth token file.
 *  - `opencode-acp`: uses the host subscription `auth.json` when present on `docker`,
 *    otherwise falls back to `AI_GATEWAY_API_KEY` / Vercel OIDC.
 */
export async function resolveAcpHarnessAuth(
  harness: AcpHarnessId,
  env: Record<string, string | undefined> = process.env,
  resolveGateway: (e: Record<string, string | undefined>) => Promise<string | undefined> = resolveGatewayCredential,
): Promise<ResolvedAcpAuth> {
  const profile = ACP_HARNESS_PROFILES[harness]
  const isDocker = sandboxProviderId(env as NodeJS.ProcessEnv) === "docker"

  if (isDocker) {
    const root = path.resolve(harnessAuthDir(env))
    const hostPath = resolveHostAuthPath(harness, env)
    if (hostPath) {
      const bytes = readSafeAuthFile(root, hostPath)
      if (bytes) {
        return {
          ok: true,
          mode: "subscription",
          seedFile: { path: sandboxAuthPathForHarness(harness), content: new Uint8Array(bytes) },
          seedSha256: sha256(bytes),
          hostPath,
          gatewayApiKey: undefined,
        }
      }
    }
  } else if (profile.authMode === "subscription-only") {
    return {
      ok: false,
      code: "PROVIDER_UNSUPPORTED",
      message: `The ${harness} ACP harness requires AGENT_SANDBOX_PROVIDER=docker (homelab).`,
    }
  }

  if (profile.authMode === "subscription-or-gateway") {
    const gatewayApiKey = await resolveGateway(env)
    if (gatewayApiKey) {
      return {
        ok: true,
        mode: "gateway",
        seedFile: undefined,
        seedSha256: undefined,
        hostPath: undefined,
        gatewayApiKey,
      }
    }
  }

  return {
    ok: false,
    code: "AUTH_REQUIRED",
    message: `AUTH_REQUIRED: No ${harness} credentials found. Run ${profile.reauthCommand} on the homelab host${
      profile.authMode === "subscription-or-gateway" ? " (or set AI_GATEWAY_API_KEY)" : ""
    }.`,
  }
}

/**
 * Seeds a subscription credential file into the sandbox's isolated state directory with mode 0600.
 */
export async function seedAcpAuthIntoSandbox(
  sandbox: Pick<SandboxHandle, "writeFiles" | "runCommand">,
  auth: Extract<ResolvedAcpAuth, { ok: true }>,
): Promise<void> {
  if (auth.mode !== "subscription") return
  await sandbox.writeFiles([auth.seedFile])
  await sandbox.runCommand({
    cmd: "chmod",
    args: ["600", auth.seedFile.path],
  })
}

function acquireLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600)
      closeSync(fd)
      return true
    } catch {
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        // lock vanished between attempts
      }
      return false
    }
  }
  return false
}

/**
 * Atomically writes refreshed credential bytes back to `hostPath` (mode 0600) under a lockfile.
 */
export function atomicWriteHostAuthFile(hostPath: string, bytes: Uint8Array): boolean {
  const dir = path.dirname(hostPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lockPath = `${hostPath}.lock`
  if (!acquireLock(lockPath)) return false
  const tmpPath = `${hostPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
  try {
    writeFileSync(tmpPath, bytes, { mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, hostPath)
    return true
  } catch {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore
    }
    return false
  } finally {
    try {
      unlinkSync(lockPath)
    } catch {
      // ignore
    }
  }
}

/**
 * Reads the credential file back from a Docker sandbox after a turn and atomically updates
 * the host auth file if its SHA-256 changed (e.g. OAuth token refresh). Never logs token bytes.
 */
export async function syncRefreshedAcpAuthFromSandbox(opts: {
  sandbox: Pick<SandboxHandle, "readFileToBuffer">
  harness: AcpHarnessId
  seedSha256?: string
  env?: Record<string, string | undefined>
}): Promise<{ synced: boolean }> {
  const env = opts.env ?? process.env
  if (sandboxProviderId(env as NodeJS.ProcessEnv) !== "docker") return { synced: false }
  const hostPath = resolveHostAuthPath(opts.harness, env)
  if (!hostPath) return { synced: false }

  const updated = await opts.sandbox.readFileToBuffer({ path: sandboxAuthPathForHarness(opts.harness) }).catch(() => null)
  if (!updated || updated.byteLength === 0 || updated.byteLength > MAX_AUTH_FILE_BYTES) {
    return { synced: false }
  }

  const nextHash = sha256(updated)
  if (opts.seedSha256 && nextHash === opts.seedSha256) {
    return { synced: false }
  }

  // Also compare against current host file on disk to avoid unnecessary rewrites.
  const root = path.resolve(harnessAuthDir(env))
  const currentHost = readSafeAuthFile(root, hostPath)
  if (currentHost && sha256(currentHost) === nextHash) {
    return { synced: false }
  }

  return { synced: atomicWriteHostAuthFile(hostPath, updated) }
}
