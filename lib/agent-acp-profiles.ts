/**
 * Declarative registry of Agent Client Protocol (ACP) harness profiles.
 *
 * Each profile describes how Compass's universal ACP client (`scripts/agent/acp-turn-entry.ts`)
 * launches, isolates, authenticates, and validates models for an ACP-speaking CLI binary.
 *
 * Adding a future ACP harness (e.g. `claude-acp`, `codex-acp`, `gemini-acp`) is a single entry
 * here plus optional Docker/homelab packaging — no new turn-entry script or event mapper needed.
 */

export const ACP_SDK_PINNED_VERSION = "2.12.1"

export type AcpHarnessId = "antigravity" | "opencode-acp"

export const ACP_HARNESS_IDS: readonly AcpHarnessId[] = ["antigravity", "opencode-acp"]

export type AcpIsolationMode = "home" | "xdg"

export type AcpAuthMode = "subscription-only" | "subscription-or-gateway"

export type AcpHarnessProfile = {
  readonly id: AcpHarnessId
  readonly label: string
  /** Binary name or default path inside the sandbox. Overridable via `binEnvVar`. */
  readonly defaultBin: string
  /** Optional env var overriding the binary path inside the sandbox. */
  readonly binEnvVar: string
  /** CLI arguments passed to start the ACP stdio server. */
  readonly args: readonly string[]
  /** Default model id when neither user nor agent specifies one. */
  readonly defaultModel: string
  /** Env var overriding the deployment default model for this harness. */
  readonly defaultModelEnvVar: string
  /** Allowed model id regex for this harness. */
  readonly modelPattern: RegExp
  /** How per-conversation state is isolated inside the sandbox. */
  readonly isolationMode: AcpIsolationMode
  /** Container-local root directory for isolated per-conversation state. */
  readonly sandboxStateDir: string
  /** Credential mode: subscription file only, or subscription file with AI Gateway fallback. */
  readonly authMode: AcpAuthMode
  /** Relative path of the subscription credential file inside `sandboxStateDir`. */
  readonly sandboxAuthRelPath: string
  /** Subdirectory + filename under the host auth root (`AGENT_HARNESS_AUTH_DIR`). */
  readonly hostAuthRelPath: string
  /** Human-readable CLI command to re-authenticate on the homelab host. */
  readonly reauthCommand: string
}

export const ACP_HARNESS_PROFILES: Readonly<Record<AcpHarnessId, AcpHarnessProfile>> = {
  antigravity: {
    id: "antigravity",
    label: "Gemini Antigravity (ACP)",
    defaultBin: "agy",
    binEnvVar: "AGY_BIN",
    args: ["acp", "--stdio", "--disable-telemetry"],
    defaultModel: "gemini-4-neon-high",
    defaultModelEnvVar: "AGENT_ANTIGRAVITY_MODEL",
    modelPattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
    isolationMode: "home",
    sandboxStateDir: "/vercel/sandbox/.acp-home",
    authMode: "subscription-only",
    sandboxAuthRelPath: ".gemini/antigravity-cli/antigravity-oauth-token",
    hostAuthRelPath: "antigravity/antigravity-oauth-token",
    reauthCommand: "./bin/auth-harness.sh antigravity",
  },
  "opencode-acp": {
    id: "opencode-acp",
    label: "OpenCode (ACP)",
    defaultBin: "opencode",
    binEnvVar: "OPENCODE_BIN",
    args: ["acp"],
    defaultModel: "anthropic/claude-sonnet-5.5",
    defaultModelEnvVar: "AGENT_OPENCODE_MODEL",
    modelPattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,49}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/,
    isolationMode: "xdg",
    sandboxStateDir: "/vercel/sandbox/.acp-state",
    authMode: "subscription-or-gateway",
    sandboxAuthRelPath: "data/opencode/auth.json",
    hostAuthRelPath: "opencode-acp/auth.json",
    reauthCommand: "./bin/auth-harness.sh opencode-acp",
  },
}

export function isAcpHarness(value: string | null | undefined): value is AcpHarnessId {
  return value === "antigravity" || value === "opencode-acp"
}

export function getAcpHarnessProfile(id: AcpHarnessId): AcpHarnessProfile {
  return ACP_HARNESS_PROFILES[id]
}

export function acpDefaultModel(id: AcpHarnessId, env: Record<string, string | undefined> = process.env): string {
  const profile = ACP_HARNESS_PROFILES[id]
  const override = env[profile.defaultModelEnvVar]?.trim()
  return override && profile.modelPattern.test(override) ? override : profile.defaultModel
}
