/**
 * Reusable Vercel Sandbox mechanics for the in-app agent runtime.
 *
 * Productionizes the throwaway spike (branch feat/agent-sdk-sandbox-spike):
 *  - `buildGoldenSnapshot()` — create a sandbox, `npm install` the agent deps,
 *    and `session.snapshot()` it, so agent turns can boot warm (~200ms) instead
 *    of paying the ~10s cold install every turn.
 *  - `bootSandboxFromSnapshot()` — the warm boot path used by the turn service.
 *  - `deleteGoldenSnapshot()` — delete a golden snapshot from Vercel Sandbox
 *    storage. Every rebuild leaves the *previous* golden snapshot orphaned
 *    unless the caller explicitly deletes it (see
 *    POST /api/admin/rebuild-agent-snapshot, which does this after the new
 *    snapshot is confirmed persisted) — each one is ~450MB, and left
 *    unattended these silently accumulate until the team's Snapshot Storage
 *    quota is exceeded and Vercel starts rejecting ALL sandbox creation
 *    account-wide with a 402.
 *
 * DESIGN NOTE — only DEPENDENCIES are baked into the snapshot, not the agent
 * entry script. The entry script is written per-turn (cheap) in Phase 3, so
 * iterating on agent logic does NOT require a snapshot rebuild — only changing
 * the snapshot recipe does. `computeDepsFingerprint()` captures exactly that
 * surface, and AgentRuntimeConfig.depsFingerprint records which recipe a
 * snapshot was built from (drift detection). See docs/decisions/0001-…§3.
 *
 * Secrets are NEVER written during the build — they are passed at runCommand
 * time on the warm path only, so no secret enters a snapshot's filesystem.
 *
 * BROWSER — the snapshot also bakes a headless Chromium, used two
 * ways: host-side capture in lib/capture-screenshot.ts, and directly by the
 * agent via Bash. Chromium arrives DECLARATIVELY, as the
 * `@playwright/browser-chromium` dependency whose install hook downloads only
 * Chromium (not Firefox/WebKit) and pins `playwright-core` to the identical
 * version. That matters: the obvious alternative — `npx playwright install
 * chromium` — resolves the CLI from the registry independently of the runtime
 * library, so the two can drift to different versions and the browser is then
 * only findable by filesystem search. Keeping the browser in package.json also
 * means the existing fingerprint covers it for free.
 *
 * Because the install hook is what fetches the browser, `npm install` here must
 * never gain `--ignore-scripts`: that would silently produce a browserless
 * snapshot. The build's own smoke check (below) is what catches that.
 */

import { createHash } from "node:crypto"
import { Sandbox } from "@vercel/sandbox"
import type { NetworkPolicy, SandboxHandle, SandboxProvider } from "@/lib/sandbox-provider"
import { getSandboxProvider, sandboxProviderId } from "@/lib/sandbox-provider-select"
import { wrapVercelSandbox } from "@/lib/sandbox-provider-vercel"
import { PERSISTENT_SANDBOX_LOOKUP_FAILED } from "@/lib/agent-sandbox-fence"

/** The active substrate, chosen by AGENT_SANDBOX_PROVIDER. Resolved per call so the setting is read live. */
const provider = {
  boot: (...args: Parameters<SandboxProvider["boot"]>) => getSandboxProvider().boot(...args),
  getByName: (...args: Parameters<SandboxProvider["getByName"]>) => getSandboxProvider().getByName(...args),
  stopByName: (...args: Parameters<SandboxProvider["stopByName"]>) => getSandboxProvider().stopByName(...args),
  deleteImage: (...args: Parameters<SandboxProvider["deleteImage"]>) => getSandboxProvider().deleteImage(...args),
  isNotFound: (error: unknown) => getSandboxProvider().isNotFound(error),
  isSnapshotGone: (error: unknown) => getSandboxProvider().isSnapshotGone(error),
}
import { OPENCODE_PINNED_VERSION } from "@/lib/agent-harness"
import { ACP_SDK_PINNED_VERSION } from "@/lib/agent-acp-profiles"
import {
  AGENT_SANDBOX_RETENTION_MS,
  decideSandboxReuse,
  reusedSandboxCleanupScript,
  type ExistingSandboxState,
  type PreviousRunState,
  type SandboxReuseReason,
} from "@/lib/agent-sandbox-reuse"

export const SANDBOX_RUNTIME = "node24"

/** The docker provider builds its golden image from a base image (deploy/agent-sandbox/Dockerfile) instead of a Vercel runtime. */
function usesDockerProvider(): boolean {
  return sandboxProviderId() === "docker"
}

export function dockerBaseImage(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_SANDBOX_DOCKER_BASE_IMAGE?.trim() || "compass-agent-base:latest"
}

/**
 * Chromium's system libraries on the docker base image (Debian). The Vercel build installs the dnf list above; here Playwright knows
 * its own dependency list, so it is asked for it once playwright-core has been installed.
 */
const DOCKER_SYSTEM_DEPS_ARGS = ["playwright-core", "install-deps", "chromium"]
/** Package-manager caches only; nothing the agent runtime reads. */
const DOCKER_IMAGE_TRIM_SCRIPT = "apt-get clean && rm -rf /var/lib/apt/lists/* /root/.npm /home/*/.npm"

const SANDBOX_TIMEOUT_MS = 5 * 60_000

/**
 * The build does far more work than a turn does — a `dnf` transaction, an npm
 * install that pulls a ~150MB browser, and two Chromium launches — so it gets
 * its own, longer budget. The 5-minute default stays where it belongs: bounding
 * warm boots that run per turn.
 */
const SNAPSHOT_BUILD_TIMEOUT_MS = 15 * 60_000

/** Pinned exactly: the browser payload and the library that drives it must match. */
const PLAYWRIGHT_VERSION = "1.61.0"

/**
 * Shared libraries headless Chromium dlopen()s at startup, absent from the
 * Amazon Linux 2023 base image. Installed with `dnf` (so: `sudo: true`).
 * Playwright's own `install --with-deps` only knows Debian/Ubuntu, which is why
 * this list is maintained by hand.
 *
 * Part of the snapshot fingerprint — editing it forces a rebuild.
 */
export const SANDBOX_SYSTEM_PACKAGES: readonly string[] = [
  "alsa-lib",
  "atk",
  "cups-libs",
  "gtk3",
  "libXcomposite",
  "libXdamage",
  "libXrandr",
  "mesa-libgbm",
  "nspr",
  "nss",
  "pango",
]

/**
 * GitHub CLI baked into the snapshot for the agent's shell (workspaces with approved
 * GitHub repos; lib/agent-github-access.ts). Pinned and checksum-verified: it is
 * downloaded once at snapshot build, never at turn time (turn egress is allowlisted).
 * git itself ships in the base image. Part of the snapshot fingerprint.
 */
export const GH_CLI = {
  version: "2.103.0",
  sha256: "fdd768eb70f6409f80fcfa9f3a1c0adf0fc98d827ab3ce0bed2ac22762c5d786",
} as const

/** The shell script that installs GH_CLI to /usr/local/bin and fails the build if the checksum or the binary is wrong. */
export function ghInstallScript(): string {
  const file = `gh_${GH_CLI.version}_linux_amd64.tar.gz`
  return [
    "set -euo pipefail",
    "cd \"$(mktemp -d)\"",
    `curl -fsSL -o ${file} https://github.com/cli/cli/releases/download/v${GH_CLI.version}/${file}`,
    `echo "${GH_CLI.sha256}  ${file}" | sha256sum -c -`,
    `tar -xzf ${file}`,
    `sudo install -m 0755 gh_${GH_CLI.version}_linux_amd64/bin/gh /usr/local/bin/gh`,
    "gh --version",
    "git --version",
  ].join("\n")
}

/**
 * Flags headless Chromium needs inside a container: no user namespaces for its
 * own sandbox, and /dev/shm is too small for the default shared-memory backend.
 * Exported so every launch site (build smoke check, capture library, the
 * agent's own scripts) uses one definition.
 */
export const CHROMIUM_LAUNCH_ARGS: readonly string[] = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
]

/**
 * Single source of truth for the sandbox's dependency set. Changing this is
 * what necessitates a golden-snapshot rebuild (via
 * POST /api/admin/rebuild-agent-snapshot).
 *
 * NOTE — `PLAYWRIGHT_BROWSERS_PATH` is NOT set for the build or for host-side
 * capture. Left unset, the install hook writes to playwright-core's own default
 * cache and those readers use that same default, so they agree by construction.
 * The one exception is the unprivileged Bash jail, which cannot read that cache:
 * it is pointed at the shared copy (SHARED_BROWSERS_PATH, below) for its own
 * commands only.
 */
export const SANDBOX_DEPENDENCIES: Record<string, string> = {
  "@anthropic-ai/claude-agent-sdk": "0.3.224",
  "@modelcontextprotocol/sdk": "^1.29.0",
  // ADR 0019 (Docs as a Virtual Filesystem): turn-entry.ts's `docsfs` in-process
  // MCP server wraps @rbcodelabs/geode-headless's /wiki subpath
  // (openWikiSession) for the sandbox-local delete/move/final-state-read
  // mechanics. Pinned to the exact version Compass already depends on
  // host-side (package.json) so both sides of the pilot stay in lockstep.
  "@rbcodelabs/geode-headless": "0.1.0",
  // EXPERIMENTAL opencode harness (AGENT_HARNESS=opencode; lib/agent-harness.ts): the CLI
  // (platform binary arrives via its optionalDependencies, resolved for linux-x64 at
  // install) and the SDK client used by scripts/agent/opencode-turn-entry.ts. Baked in so
  // one golden snapshot serves both harnesses; the Claude path never loads them.
  "opencode-ai": OPENCODE_PINNED_VERSION,
  "@opencode-ai/sdk": OPENCODE_PINNED_VERSION,
  // Universal ACP harness client SDK (scripts/agent/acp-turn-entry.ts).
  "@agentclientprotocol/sdk": ACP_SDK_PINNED_VERSION,
  "@playwright/browser-chromium": PLAYWRIGHT_VERSION,
  "playwright-core": PLAYWRIGHT_VERSION,
  zod: "^4.0.0",
}

/** The canonical package.json installed inside the sandbox (deps only). */
export function sandboxPackageJson(): string {
  return JSON.stringify(
    { name: "agent-sandbox", private: true, type: "module", dependencies: SANDBOX_DEPENDENCIES },
    null,
    2
  )
}

/**
 * Everything that determines a snapshot's contents. Wider than package.json:
 * the system libraries and the runtime are baked in too, and a change to either
 * is just as stale-making as a dependency bump. `recipeVersion` is bumped when
 * the build steps themselves change in a way npm can't express, which also
 * guarantees every previously stored fingerprint mismatches and rebuilds.
 */
function snapshotRecipe(): string {
  return JSON.stringify({
    recipeVersion: 4,
    runtime: SANDBOX_RUNTIME,
    ghCli: GH_CLI,
    packageJson: sandboxPackageJson(),
    systemPackages: SANDBOX_SYSTEM_PACKAGES,
    // Only present for docker, so the Vercel fingerprint (and every stored one) is unchanged.
    ...(usesDockerProvider() ? { provider: "docker", baseImage: dockerBaseImage() } : {}),
  })
}

/**
 * SHA-256 of the canonical snapshot recipe. Records what a golden snapshot was
 * built from; a mismatch means the snapshot is stale.
 *
 * Named `depsFingerprint` for history, not accuracy — it now covers the system
 * libraries and runtime as well, and the AgentRuntimeConfig column of the same
 * name is the persisted form. Renaming both is a mechanical change deliberately
 * deferred while several agent-runtime branches are in flight.
 */
export function computeDepsFingerprint(): string {
  return createHash("sha256").update(snapshotRecipe()).digest("hex")
}

/**
 * World-readable home for the baked Chromium. The npm install hook writes the
 * browser under the BUILD user's home (mode 700), which the unprivileged
 * agentbash Bash jail cannot read, and the jail's own default cache
 * (/home/agentbash/.cache/ms-playwright) is empty. So the build copies the
 * browser here and the jail is pointed at it via PLAYWRIGHT_BROWSERS_PATH
 * (scripts/agent/github-access.ts SHARED_BROWSERS_PATH, kept equal by a test).
 * Host-side capture runs as the build user and keeps using the default cache.
 */
export const SHARED_BROWSERS_PATH = "/opt/ms-playwright"

/**
 * Copy the browser cache somewhere every user can read, then prove an unrelated
 * user can see the binary. `set -e` plus `pipefail` makes a missing cache or an
 * unreadable copy fail the build rather than ship a snapshot the jail cannot use.
 */
export const SHARE_BROWSER_SCRIPT = [
  "set -eo pipefail",
  "test -d ~/.cache/ms-playwright",
  "sudo mkdir -p " + SHARED_BROWSERS_PATH,
  "sudo cp -a ~/.cache/ms-playwright/. " + SHARED_BROWSERS_PATH + "/",
  "sudo chmod -R a+rX " + SHARED_BROWSERS_PATH,
  // Prove an unrelated user can EXECUTE the binary (access(X_OK) as nobody also fails on a noexec mount or an untraversable parent), not merely list it.
  "CHROME=\"$(find " + SHARED_BROWSERS_PATH + " -type f -name chrome -print -quit)\"",
  'test -n "$CHROME"',
  'sudo -n -u nobody test -x "$CHROME"',
  "echo shared browser is readable by other users",
].join("\n")

/** Written, run, and deleted during the build; never part of the snapshot. */
const BROWSER_SMOKE_PATH = "browser-smoke.mjs"
const OPENCODE_SMOKE_PATH = "opencode-smoke.mjs"

/**
 * Proves the opencode CLI binary (a platform-specific download) runs in this
 * environment at the pinned version, and that the SDK client resolves. Same two-phase
 * use as the browser smoke: before snapshotting and again after a warm boot.
 */
const OPENCODE_SMOKE_SCRIPT = `import { execFileSync } from "node:child_process"
const expected = ${JSON.stringify(OPENCODE_PINNED_VERSION)}
const version = execFileSync("./node_modules/.bin/opencode", ["--version"], { encoding: "utf8" }).trim()
if (version !== expected) throw new Error("opencode version " + version + " != pinned " + expected)
const sdk = await import("@opencode-ai/sdk/v2/client")
if (typeof sdk.createOpencodeClient !== "function") throw new Error("@opencode-ai/sdk/v2/client has no createOpencodeClient")
console.log("opencode ok version=" + version)
`

/**
 * Launches the baked Chromium and takes a real screenshot. Run before the
 * snapshot is taken (does the browser work at all?) and again after booting
 * from it (did the browser survive the snapshot round-trip?) — the second
 * question is the one that cannot be answered any other way, since whether a
 * cache directory is captured is a property of the platform, not of this code.
 */
const BROWSER_SMOKE_SCRIPT = `import { chromium } from "playwright-core"

const browser = await chromium.launch({ args: ${JSON.stringify(CHROMIUM_LAUNCH_ARGS)} })
try {
  const version = browser.version()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.setContent("<h1>compass sandbox browser smoke</h1>")
  const shot = await page.screenshot({ type: "png" })
  if (!shot || shot.length === 0) throw new Error("screenshot produced no bytes")
  console.log("chromium ok version=" + version + " pngBytes=" + shot.length)
} finally {
  await browser.close()
}
`

export type BuildSnapshotResult = {
  snapshotId: string
  depsFingerprint: string
  sizeBytes: number
  browserVersion: string
  timings: {
    createMs: number
    systemDepsMs: number
    installMs: number
    smokeMs: number
    snapshotMs: number
    verifyMs: number
    totalMs: number
  }
}

/**
 * Run a command to completion, streaming its output to `emit`, and throw on a
 * non-zero exit. Streaming matters for the slow steps here (`dnf`, `npm
 * install`): the rebuild endpoint reports progress live, and a failure shows
 * the package manager's own diagnostics rather than just an exit code.
 */
export async function runStep(
  sandbox: SandboxHandle,
  label: string,
  params: { cmd: string; args: string[]; sudo?: boolean },
  emit: (line: string) => void
): Promise<string> {
  const command = await sandbox.runCommand({ ...params, detached: true })
  let output = ""
  for await (const log of command.logs()) {
    output += log.data
    emit(`[${label}:${log.stream}] ${log.data.trimEnd()}`)
  }
  const result = await command.wait()
  if (result.exitCode !== 0) {
    throw new Error(`${label} failed with exit code ${result.exitCode}`)
  }
  return output
}

/**
 * Build a golden snapshot: fresh sandbox → system libraries → `npm install`
 * (which also fetches Chromium) → browser smoke check → `session.snapshot()` →
 * verify the browser still works when booted from that snapshot.
 *
 * Note `snapshot()` stops the session, so no agent is run and no secret is
 * present. Returns the new snapshot id + the fingerprint it was built from.
 *
 * Both browser checks are deliberate: a snapshot that boots but cannot launch
 * Chromium is indistinguishable from a good one until an agent turn or a
 * thumbnail job fails on it, by which point the broken snapshot is already live
 * for every user. Failing the build instead keeps the previous snapshot in
 * place, since the caller only persists a snapshot id this function returned.
 */
export async function buildGoldenSnapshot(opts?: {
  onProgress?: (line: string) => void
}): Promise<BuildSnapshotResult> {
  const emit = opts?.onProgress ?? (() => {})
  const startedAt = Date.now()
  const dockerBuild = usesDockerProvider()
  let sandbox: SandboxHandle | undefined
  let snapshotted = false
  try {
    const createStart = Date.now()
    sandbox = dockerBuild
      ? await provider.boot({ snapshotId: dockerBaseImage(), timeoutMs: SNAPSHOT_BUILD_TIMEOUT_MS, name: `compass-golden-build-${Date.now()}` })
      : wrapVercelSandbox(await Sandbox.create({
          runtime: SANDBOX_RUNTIME,
          timeout: SNAPSHOT_BUILD_TIMEOUT_MS,
        }))
    const createMs = Date.now() - createStart
    emit(`sandbox created: ${sandbox.name} (${createMs}ms)`)

    let systemDepsMs = 0
    if (!dockerBuild) {
      emit(`installing ${SANDBOX_SYSTEM_PACKAGES.length} system libraries for Chromium...`)
      const systemDepsStart = Date.now()
      await runStep(
        sandbox,
        "dnf",
        { cmd: "dnf", args: ["-y", "install", ...SANDBOX_SYSTEM_PACKAGES], sudo: true },
        emit
      )
      systemDepsMs = Date.now() - systemDepsStart
      emit(`system libraries installed (${systemDepsMs}ms)`)
    }

    emit(`installing GitHub CLI ${GH_CLI.version} (checksum-verified)...`)
    await runStep(sandbox, "gh", { cmd: "bash", args: ["-c", ghInstallScript()] }, emit)

    await sandbox.writeFiles([{ path: "package.json", content: sandboxPackageJson() }])
    emit("wrote package.json; running npm install (includes Chromium download)...")

    const installStart = Date.now()
    await runStep(
      sandbox,
      "npm",
      { cmd: "npm", args: ["install", "--no-audit", "--no-fund"] },
      emit
    )
    const installMs = Date.now() - installStart
    emit(`npm install finished (${installMs}ms)`)

    if (dockerBuild) {
      emit("installing Chromium system libraries (playwright install-deps)...")
      const systemDepsStart = Date.now()
      await runStep(sandbox, "install-deps", { cmd: "npx", args: ["--no-install", ...DOCKER_SYSTEM_DEPS_ARGS], sudo: true }, emit)
      systemDepsMs = Date.now() - systemDepsStart
      emit(`system libraries installed (${systemDepsMs}ms)`)
      // A committed image keeps every byte the build wrote, unlike a Vercel snapshot of a squashed filesystem; drop the package caches.
      await runStep(sandbox, "trim", { cmd: "sh", args: ["-c", DOCKER_IMAGE_TRIM_SCRIPT], sudo: true }, emit)
    }

    emit("copying Chromium to " + SHARED_BROWSERS_PATH + " so the Bash jail user can read it...")
    await runStep(sandbox, "share-browser", { cmd: "bash", args: ["-c", SHARE_BROWSER_SCRIPT] }, emit)

    emit("smoke-checking Chromium before snapshotting...")
    const smokeStart = Date.now()
    const smokeOutput = await runBrowserSmokeCheck(sandbox, "smoke", emit)
    const smokeMs = Date.now() - smokeStart
    const browserVersion = parseBrowserVersion(smokeOutput)
    emit(`Chromium works: version ${browserVersion} (${smokeMs}ms)`)

    emit("smoke-checking the shared browser copy (the path the Bash jail uses)...")
    emit(await runBrowserSmokeCheck(sandbox, "smoke-shared", emit, SHARED_BROWSERS_PATH))

    emit("smoke-checking opencode before snapshotting...")
    emit(await runOpencodeSmokeCheck(sandbox, "opencode-smoke", emit))

    // Keep the snapshot dependencies-only, per the design note above.
    await runStep(sandbox, "rm", { cmd: "rm", args: ["-f", BROWSER_SMOKE_PATH, OPENCODE_SMOKE_PATH] }, emit)

    const snapStart = Date.now()
    const snap = await sandbox.snapshot()
    const snapshotMs = Date.now() - snapStart
    snapshotted = true // snapshot() stops the session; do not stop() again
    emit(`snapshot created: ${snap.imageId} (${snapshotMs}ms, ${snap.sizeBytes} bytes)`)

    const verifyStart = Date.now()
    await verifySnapshotBrowser(snap.imageId, emit)
    const verifyMs = Date.now() - verifyStart
    emit(`snapshot verified: Chromium launches after warm boot (${verifyMs}ms)`)

    return {
      snapshotId: snap.imageId,
      depsFingerprint: computeDepsFingerprint(),
      sizeBytes: snap.sizeBytes,
      browserVersion,
      timings: {
        createMs,
        systemDepsMs,
        installMs,
        smokeMs,
        snapshotMs,
        verifyMs,
        totalMs: Date.now() - startedAt,
      },
    }
  } finally {
    if (sandbox && !snapshotted) {
      try {
        await sandbox.stop()
      } catch {
        // best-effort cleanup
      }
    }
  }
}

/** Write the smoke script into a sandbox, run it, and return its output. */
async function runBrowserSmokeCheck(
  sandbox: SandboxHandle,
  label: string,
  emit: (line: string) => void,
  browsersPath?: string
): Promise<string> {
  await sandbox.writeFiles([{ path: BROWSER_SMOKE_PATH, content: BROWSER_SMOKE_SCRIPT }])
  // With a path, run through env so PLAYWRIGHT_BROWSERS_PATH is set for this launch only.
  return browsersPath
    ? runStep(sandbox, label, { cmd: "env", args: ["PLAYWRIGHT_BROWSERS_PATH=" + browsersPath, "node", BROWSER_SMOKE_PATH] }, emit)
    : runStep(sandbox, label, { cmd: "node", args: [BROWSER_SMOKE_PATH] }, emit)
}

async function runOpencodeSmokeCheck(
  sandbox: SandboxHandle,
  label: string,
  emit: (line: string) => void
): Promise<string> {
  await sandbox.writeFiles([{ path: OPENCODE_SMOKE_PATH, content: OPENCODE_SMOKE_SCRIPT }])
  return runStep(sandbox, label, { cmd: "node", args: [OPENCODE_SMOKE_PATH] }, emit)
}

/**
 * Boot the freshly built snapshot and confirm Chromium still launches from it.
 * The browser lives in playwright-core's cache directory, and whether the
 * platform captures that directory is not something this code controls — so it
 * is observed once per rebuild rather than assumed.
 */
async function verifySnapshotBrowser(
  snapshotId: string,
  emit: (line: string) => void
): Promise<void> {
  const sandbox = await bootSandboxFromSnapshot(snapshotId, { timeoutMs: 2 * 60_000 })
  try {
    await runBrowserSmokeCheck(sandbox, "verify", emit)
    await runBrowserSmokeCheck(sandbox, "verify-shared", emit, SHARED_BROWSERS_PATH)
    await runOpencodeSmokeCheck(sandbox, "verify-opencode", emit)
  } catch (error) {
    throw new Error(
      `snapshot ${snapshotId} was created but Chromium does not launch when booted from it ` +
        `(the browser cache may not survive snapshotting): ${
          error instanceof Error ? error.message : String(error)
        }`
    )
  } finally {
    try {
      await sandbox.stop()
    } catch {
      // best-effort cleanup; the sandbox timeout is the backstop
    }
  }
}

/** Pull the reported browser version out of the smoke script's stdout. */
function parseBrowserVersion(smokeOutput: string): string {
  return smokeOutput.match(/chromium ok version=(\S+)/)?.[1] ?? "unknown"
}

/**
 * Boot a fresh sandbox FROM a golden snapshot (warm path). Dependencies are
 * already installed; the caller writes the per-turn entry script and runs it.
 *
 * `timeoutMs` shortens the sandbox lifetime for short-lived callers (the snapshot
 * smoke check and screenshot capture) and, for detached runs, bounds a run that outlives
 * its starting request: the sandbox own timeout, not the function, is what ends it. The
 * 5-minute default is kept for the synchronous fallback path. `name` makes the sandbox
 * addressable later (`Sandbox.get({ name })`), which is how the sweeper reaches a run
 * nobody is watching. `tags` labels it for cost attribution. `networkPolicy` restricts
 * egress for the sandbox's whole lifetime; it is applied at creation so there is no
 * window in which the shell could run before the policy.
 */
export async function bootSandboxFromSnapshot(
  snapshotId: string,
  opts?: { timeoutMs?: number; name?: string; tags?: Record<string, string>; networkPolicy?: NetworkPolicy; persistent?: boolean; snapshotExpirationMs?: number; signal?: AbortSignal }
): Promise<SandboxHandle> {
  return provider.boot({
    snapshotId,
    timeoutMs: opts?.timeoutMs ?? SANDBOX_TIMEOUT_MS,
    ...(opts?.networkPolicy ? { networkPolicy: opts.networkPolicy } : {}),
    ...(opts?.name ? { name: opts.name } : {}),
    ...(opts?.tags ? { tags: opts.tags } : {}),
    ...(opts?.persistent !== undefined ? { persistent: opts.persistent } : {}),
    ...(opts?.snapshotExpirationMs ? { snapshotExpirationMs: opts.snapshotExpirationMs } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
}

/**
 * Stop a sandbox by name, for a caller that holds only the name — the run
 * sweeper and the run finalizer, neither of which has the original handle.
 *
 * Throws when the sandbox cannot be reached (already stopped, already collected,
 * never created). Callers treat that as "nothing left to stop": the sandbox's own
 * platform-side timeout is the backstop, so a failed stop costs money, not
 * correctness.
 */
export async function stopSandboxByName(name: string): Promise<void> {
  // Stopping a persistent sandbox is a pause: the platform snapshots its disk and the next turn resumes it.
  await provider.stopByName(name)
}

/**
 * Look a sandbox up by name through the active provider, for a caller that holds only the name (a run-event reader,
 * which may be adopting a run another container started). `resume: false` never starts a stopped sandbox.
 */
export async function getSandboxByName(name: string, opts?: { resume?: boolean }): Promise<SandboxHandle> {
  return provider.getByName(name, opts)
}

/** The platform-reported state the reuse decision reads. A handle with no session reads as not running. */
function describeSandbox(sandbox: SandboxHandle): ExistingSandboxState {
  try {
    return { status: sandbox.status, tags: sandbox.tags }
  } catch {
    return { status: "unknown" }
  }
}

function isNotFound(error: unknown): boolean {
  return provider.isNotFound(error)
}

/**
 * Resuming a stopped persistent sandbox answers 410 "snapshot_not_found" when the platform no longer holds its
 * snapshot (expired, or the sandbox stopped without one). The disk is already gone, so there is nothing to protect.
 */
export function isSnapshotGone(error: unknown): boolean {
  return provider.isSnapshotGone(error)
}

export type ConversationSandboxResult = { sandbox: SandboxHandle; reused: boolean; reason: SandboxReuseReason }

/**
 * Get this conversation's sandbox. Conversation sandboxes are PERSISTENT and are never deleted by the turn
 * path: their disk is the user's work (repo clones), so every outcome other than "no sandbox yet" keeps it.
 *   - warm: still running from the previous turn (decideSandboxReuse) -> use as is.
 *   - resume: stopped, or running but not trustworthy -> stop it if running, then resume from its persisted
 *     disk. The egress policy is re-applied (it can differ from the one it was created with) BEFORE any
 *     agent code runs, and last turn's per-turn files and stray processes are removed.
 *   - boot: no sandbox under the name -> a fresh one from the golden snapshot.
 * A resume that fails throws instead of falling back to a clean boot, because a clean boot would have to
 * discard the disk. The turn fails visibly and the next attempt resumes again.
 *
 * The caller has already made the run non-terminal (createAgentRun's RUN_IN_FLIGHT check), so no
 * other turn of this conversation can be using the sandbox while we look at it.
 *
 * `requiredMs` is how long this turn needs the sandbox to stay alive from now; its platform timeout is
 * extended to cover it (a resumed sandbox starts with only a couple of minutes).
 */
export async function acquireConversationSandbox(opts: {
  name: string
  snapshotId: string
  profile: string
  previous: PreviousRunState | null
  requiredMs: number
  boot: { timeoutMs: number; tags: Record<string, string>; networkPolicy: NetworkPolicy }
}): Promise<ConversationSandboxResult> {
  let existing: SandboxHandle | null = null
  let lookupFailed = false
  try {
    existing = await provider.getByName(opts.name, { resume: false })
  } catch (error) {
    if (!isNotFound(error)) {
      lookupFailed = true
      console.warn("[agent-sandbox] conversation sandbox lookup failed", { name: opts.name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  // Without a successful lookup we cannot tell "no sandbox" from "sandbox we cannot see"; creating under the
  // name could collide with (or, worse, shadow) someone's saved work. Fail the turn instead.
  if (lookupFailed) {
    const error = new Error("Could not look up this conversation's sandbox; try again.")
    error.name = PERSISTENT_SANDBOX_LOOKUP_FAILED
    throw error
  }

  const decision = decideSandboxReuse({
    enabled: true,
    existing: existing ? describeSandbox(existing) : null,
    profile: opts.profile,
    name: opts.name,
    previous: opts.previous,
  })

  let resumed: SandboxHandle | null = null
  let bootReason: SandboxReuseReason = decision.reason
  if (existing && decision.action !== "boot") {
    // On the docker/Podman provider a stopped container's rootfs (installed harness/SDK packages) is frozen to the
    // snapshot image it was created from. When the resolved snapshot has moved on, restarting that stopped container
    // boots an incompatible rootfs (e.g. ERR_MODULE_NOT_FOUND before heartbeating), so recreate it cleanly.
    const existingSnapshotId = existing.tags?.snapshotId
    if (usesDockerProvider() && existing.status === "stopped" && existingSnapshotId && existingSnapshotId !== opts.snapshotId) {
      console.warn("[agent-sandbox] stopped docker conversation container uses stale snapshot; recreating", {
        name: opts.name,
        existingSnapshotId,
        targetSnapshotId: opts.snapshotId,
      })
      await existing.delete()
      bootReason = "snapshot-mismatch"
    } else {
      let sandbox = existing
      let snapshotGone = false
      if (decision.action === "resume") {
        // Pause a running-but-untrusted sandbox first: that ends its processes and snapshots its disk.
        if (existing.status === "running") await existing.stop()
        try {
          sandbox = await provider.getByName(opts.name) // resume
          await sandbox.updateNetworkPolicy(opts.boot.networkPolicy)
        } catch (error) {
          if (!isSnapshotGone(error)) throw error
          snapshotGone = true
        }
      }
      if (decision.action === "warm") {
        // The profile tag is written once, at creation, while a resume re-applies the policy without touching the tag. So a tag match does
        // not prove the policy now in force is this turn's (shell-on, shell-off, shell-on within the idle window would match the creation tag
        // on the third turn while the second turn's narrower policy is still applied). Re-apply on every reuse; a failure fails the turn.
        await sandbox.updateNetworkPolicy(opts.boot.networkPolicy)
      }
      if (snapshotGone) {
        // Unrecoverable: free the name and fall through to a fresh boot rather than failing every future turn of this chat.
        console.warn("[agent-sandbox] conversation sandbox has no snapshot to resume; booting a fresh one", { name: opts.name })
        await existing.delete()
      } else {
        resumed = sandbox
      }
    }
  }
  if (resumed) {
    const sandbox = resumed
    await resetReusedSandbox(sandbox)
    const remaining = sandbox.expiresAt ? sandbox.expiresAt.getTime() - Date.now() : 0
    if (remaining < opts.requiredMs) await sandbox.extendTimeout(opts.requiredMs - Math.max(remaining, 0))
    return { sandbox, reused: true, reason: decision.reason }
  }

  const sandbox = await bootSandboxFromSnapshot(opts.snapshotId, {
    timeoutMs: opts.boot.timeoutMs,
    name: opts.name,
    tags: opts.boot.tags,
    persistent: true,
    snapshotExpirationMs: AGENT_SANDBOX_RETENTION_MS,
    networkPolicy: opts.boot.networkPolicy,
  })
  return { sandbox, reused: false, reason: bootReason }
}

/**
 * Remove last turn's leftovers from a reused sandbox before the new turn's files are written:
 * stray processes, and the per-turn files (the doc tree above all, so a doc deleted since the last
 * turn cannot linger). The agent's own work, notably the repo clones, is outside this set.
 * Runs with sudo because the jail user may have created files the entry user cannot remove.
 */
async function resetReusedSandbox(sandbox: SandboxHandle): Promise<void> {
  const result = await sandbox.runCommand({ cmd: "bash", args: ["-c", reusedSandboxCleanupScript("/vercel/sandbox")], sudo: true })
  if (result.exitCode !== 0) throw new Error(`reused sandbox cleanup exited ${result.exitCode}`)
}

/**
 * Delete a golden snapshot from Vercel Sandbox storage.
 *
 * Callers MUST only invoke this for a snapshot that is no longer referenced
 * by AgentRuntimeConfig.goldenSnapshotId — deleting the *current* golden
 * snapshot would leave the agent runtime with nothing to boot from. The
 * rebuild route enforces this by persisting the new snapshot id first and
 * only deleting the previous one afterward.
 *
 * Uses the same OIDC/token credential resolution as `Sandbox.create()`
 * (no explicit team/project/token wiring needed here or in production).
 * Throws on failure — callers that consider deletion best-effort (the
 * rebuild route does) should catch and log rather than fail the request.
 */
export async function deleteGoldenSnapshot(snapshotId: string): Promise<void> {
  await provider.deleteImage(snapshotId)
}
