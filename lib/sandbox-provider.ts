/**
 * The seam between Compass's agent code and whichever microVM platform runs it.
 *
 * Implementations: Vercel Sandbox (lib/sandbox-provider-vercel.ts), chosen by lib/sandbox-provider-select.ts. Nothing in this file may import a platform SDK:
 * these types are the contract a second provider must implement, so they describe what Compass
 * needs from a sandbox, not what one vendor's SDK happens to expose.
 */

/**
 * Egress restriction. A host allowlist is the only policy Compass builds (agentEgressPolicy); the
 * two strings are the endpoints. Providers that cannot express a policy natively enforce it
 * another way (for example a network namespace behind an allowlist proxy), or refuse to boot when asked for one they cannot enforce.
 */
export type NetworkPolicy =
  | "allow-all"
  | "deny-all"
  | {
      allow: string[]
      /** CIDRs that stay unreachable even if an allowed hostname resolves into them (link-local metadata addresses, private ranges). */
      denySubnets?: string[]
      /**
       * Answer the private npm registry inside the sandbox through the app (an npm gateway), so the sandbox never holds the package token.
       * Only providers that run such a gateway honor it; the Vercel provider ignores it.
       */
      npmGateway?: boolean
    }

/** One line of a command's output. */
export type LogLine = { stream: "stdout" | "stderr"; data: string }

export type RunCommandParams = {
  cmd: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  /** Run as root. Otherwise as the sandbox's default (unprivileged) user. */
  sudo?: boolean
  /** Return as soon as the command starts; the sandbox keeps running it (bounded by `timeoutMs`). */
  detached?: boolean
  signal?: AbortSignal
  /** Enforced by the sandbox, so it holds whether or not anyone awaits the command (including detached). */
  timeoutMs?: number
}

export type CommandResult = { exitCode: number }

/** A started command. `exitCode` is null until it finishes. */
export interface CommandHandle {
  readonly cmdId: string
  readonly exitCode: number | null
  logs(opts?: { signal?: AbortSignal }): AsyncIterable<LogLine>
  wait(opts?: { signal?: AbortSignal }): Promise<CommandResult>
}

/** What the platform reports. Compared as plain strings by the reuse decision (lib/agent-sandbox-reuse.ts). */
export type SandboxStatus = string

/**
 * Where and how to open a WebSocket to a run server inside a sandbox.
 * Everything provider-specific stays behind this value: the URL shape, the port, any header names and the credentials they carry.
 * Compass opens the socket with exactly these and adds only the query parameters of its own protocol.
 */
export type RunChannelEndpoint = { url: string; headers: Record<string, string> }

/**
 * A port inside a sandbox, reachable through the preview tunnel contract documented in the header of lib/preview-proxy.ts: `endpoint` is the
 * run channel endpoint of the sandbox (its URL path ends in `/run`), and the tunnel is its sibling WebSocket `/tunnel?port=<port>`, opened with
 * the same credential headers. Structurally the `PreviewTarget` that module consumes, so a host can hand this straight to it.
 */
export type PortTunnelTarget = { endpoint: RunChannelEndpoint; port: number }

export interface SandboxHandle {
  readonly name: string
  readonly status: SandboxStatus
  readonly tags: Record<string, string> | undefined
  /** When the platform will stop it, if it says. */
  readonly expiresAt: Date | undefined

  runCommand(params: RunCommandParams & { detached: true }): Promise<CommandHandle>
  runCommand(params: RunCommandParams): Promise<CommandResult>
  /** Look up a command started earlier, for a caller holding only its id. Null if unknown. */
  getCommand(cmdId: string): Promise<CommandHandle | null>

  writeFiles(files: Array<{ path: string; content: string | Uint8Array }>, opts?: { signal?: AbortSignal }): Promise<void>
  /** Null when the file does not exist. */
  readFileToBuffer(file: { path: string }): Promise<Buffer | null>

  /**
   * The run channel's address: the app opens a WebSocket here and reads the run's events from it. Optional: a provider whose
   * sandboxes cannot host a run server (Vercel Sandbox) leaves it out, and the run keeps the HTTP-callback model. Credentials
   * are minted per call, so call it for each connection attempt.
   */
  runChannel?(): Promise<RunChannelEndpoint>

  /**
   * Expose a TCP port the agent's app listens on inside the sandbox through the preview tunnel contract (see PortTunnelTarget).
   * Optional, and its presence is the capability flag (`supportsPortTunnel`): the sandbox must run the server that answers
   * `/tunnel?port=<n>` next to `/run`, so a provider without one (today Vercel Sandbox and the docker/Podman provider, neither of which
   * implements `runChannel`) leaves it out. Rejects with PortTunnelError for a port that cannot be tunnelled. Credentials are minted
   * per call, so call it for each connection attempt. Nothing in Compass calls this yet.
   */
  exposePort?(port: number): Promise<PortTunnelTarget>

  /** Add to the platform lifetime. */
  extendTimeout(durationMs: number): Promise<void>
  updateNetworkPolicy(policy: NetworkPolicy): Promise<void>

  /**
   * Make sure a managed PostgreSQL is running in the sandbox and that its saved contents are loaded. Idempotent; safe every turn.
   * Absent on providers without a sandbox agent (Vercel Sandbox). Rejects when the image cannot run one or the server will not start.
   */
  ensureDatabase?(opts: { maxDumpBytes: number; signal?: AbortSignal; artifact?: { getUrl: string } }): Promise<ManagedDatabaseStatus>

  /** Artifact mode: what this sandbox holds of the stored database (the ETag the next write must be conditional on). */
  artifactDatabaseState?(opts?: { signal?: AbortSignal }): Promise<ArtifactDatabaseState>
  /**
   * Artifact mode: dump the database if it changed and upload it to `putUrl`, which the caller signed with exactly one write condition
   * (`ifMatch` = the ETag from artifactDatabaseState, or `ifNoneMatch: "*"` when it has none). Never throws for a refusal; see ArtifactDatabaseSave.
   */
  saveArtifactDatabase?(opts: { putUrl: string; ifMatch?: string; ifNoneMatch?: "*"; signal?: AbortSignal }): Promise<ArtifactDatabaseSave>

  /**
   * Stop it and save its state as a new image, returning the image id. Ends the session, so do not
   * stop() afterwards. Only providers whose images are made by snapshotting a built sandbox support
   * this (Vercel). Providers that build images from a recipe throw.
   */
  snapshot(): Promise<{ imageId: string; sizeBytes: number }>

  /** Stop it (for a persistent sandbox: pause, keeping the disk). */
  stop(opts?: { signal?: AbortSignal }): Promise<void>
  /** Remove it and its saved state. */
  delete(): Promise<void>
}

/**
 * What the sandbox agent reports about a managed PostgreSQL after `ensureDatabase`. `restore` is what happened to a saved dump:
 * `none` (nothing saved, or the server was already running), `restored`, or `restored_with_errors` (some statements failed; the first few are listed).
 */
export type ManagedDatabaseStatus = {
  running: boolean
  host: string
  port: number
  url: string
  /** False when the server was already running, so nothing was started or restored by this call. */
  started: boolean
  restore: { status: "none" | "restored" | "restored_with_errors"; bytes?: number; errors?: number; firstErrors?: string[] }
  maxDumpBytes: number
  /** Artifact mode only: what this sandbox holds of the artifact's stored dump. */
  artifact?: ArtifactDatabaseState
}

/** What a sandbox in artifact mode knows about the stored copy of its database: the ETag it restored or last wrote (null: the store had none), and when. */
export type ArtifactDatabaseState = {
  mode: "chat" | "artifact"
  etag: string | null
  /** Epoch ms of the last successful upload or restore; null when nothing was ever stored. */
  lastUploadAt: number | null
  /** Set when a restore reported errors: nothing is uploaded, so a half-restored database never replaces a good copy. */
  uploadBlocked: string | null
  hasDump: boolean
}

/** The result of asking a sandbox to store its artifact database. `conflict`: the stored copy is not the one this sandbox started from, so nothing was replaced. */
export type ArtifactDatabaseSave =
  | { status: "saved"; etag: string; bytes: number }
  | { status: "unchanged"; etag: string; bytes?: number }
  | { status: "conflict"; http: number }
  | { status: "stale_condition"; etag: string | null }
  | { status: "blocked"; reason: string }
  | { status: "not_running" }
  | { status: "too_large"; limit: number }
  | { status: "failed"; error: string }

export type BootSandboxOptions = {
  /** Source image: a golden image id. */
  snapshotId: string
  timeoutMs: number
  /** Makes the sandbox addressable later (`getByName`), which is how the sweeper reaches a run nobody is watching. */
  name?: string
  /** Cost-attribution labels. */
  tags?: Record<string, string>
  /** Egress restriction for the sandbox's whole lifetime; applied at creation, before any shell can run. */
  networkPolicy?: NetworkPolicy
  /** Persistent sandboxes keep their disk across stop/resume. */
  persistent?: boolean
  snapshotExpirationMs?: number
  signal?: AbortSignal
}

export interface SandboxProvider {
  /** Stable identifier recorded in logs, e.g. "vercel". */
  readonly id: string

  boot(options: BootSandboxOptions): Promise<SandboxHandle>

  /**
   * Look a sandbox up by name. `resume: false` must never start a stopped sandbox. Throws an error
   * for which `isNotFound` is true when no sandbox has that name.
   */
  getByName(name: string, opts?: { resume?: boolean }): Promise<SandboxHandle>

  /** Stop (for a persistent sandbox: pause) a sandbox by name, without booting it first. */
  stopByName(name: string): Promise<void>

  /** Delete a golden image. Callers guarantee it is no longer the current one. */
  deleteImage(imageId: string): Promise<void>

  /** No sandbox with that name exists. */
  isNotFound(error: unknown): boolean
  /** A stopped persistent sandbox cannot resume because its saved disk is gone. */
  isSnapshotGone(error: unknown): boolean
}
