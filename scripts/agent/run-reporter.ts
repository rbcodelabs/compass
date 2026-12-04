// Run-callback reporter shared by the sandbox entry scripts (turn-entry.ts for the
// Claude harness, opencode-turn-entry.ts for the experimental opencode harness).
// Batches events back to Compass with a monotonic `seq`, heartbeats, and delivers
// the terminal event. Written into the sandbox next to the entry script by
// app/api/agent/turn/route.ts, so it must stay strip-only TypeScript (see the
// guard in __tests__/agent-entry-scripts.test.ts).

export type RunEventType = "status" | "agent" | "result" | "error" | "heartbeat"
type OutboundEvent = { seq: number; type: RunEventType; payload: unknown }

export type HeartbeatQuestionSnapshot = {
  id: string
  header: string | null
  question: string
  status: string
  answerText: string | null
}

/** Server caps a batch at 32 events / 256 KiB; stay comfortably inside both. */
const FLUSH_EVENT_COUNT = 32
const FLUSH_INTERVAL_MS = 500
const MAX_BATCH_BYTES = 200 * 1024
/**
 * A single event larger than this is replaced by a marker rather than dropped or
 * allowed to blow the batch cap. Generalizes the old 1 MB stdout transport guard:
 * one pathological tool result should cost its own payload, not the transcript.
 */
const MAX_EVENT_BYTES = 64 * 1024
/** Bound on unsent events when Compass is unreachable. Beyond this the oldest go. */
const MAX_BACKLOG = 256
export const DEFAULT_HEARTBEAT_MS = 15_000
export const FAST_HEARTBEAT_MS = 2_000
const MAX_ERROR_MESSAGE_CHARS = 4_000
const ALLOWED_ERROR_CALLBACK_CODES = new Set(["WORKER_REPORTED", "AWAITING_USER", "MAX_TURNS"])

/**
 * Parses `AGENT_TURN_TIMEOUT_MS` from the sandbox environment, falling back to
 * `fallbackMs` (4 minutes on the non-durable SSE path) when unset or invalid.
 */
export function parseTurnTimeoutMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs
  return Math.floor(parsed)
}

/** Formats a clear, user-visible error message when a turn hits its wall-clock timeout. */
export function formatTurnTimeoutMessage(timeoutMs: number): string {
  if (timeoutMs >= 60_000) {
    const minutes = Math.round(timeoutMs / 60_000)
    return `This turn timed out after ${minutes} ${minutes === 1 ? "minute" : "minutes"}. Send a follow-up message to continue.`
  }
  const seconds = Math.max(1, Math.round(timeoutMs / 1_000))
  return `This turn timed out after ${seconds} ${seconds === 1 ? "second" : "seconds"}. Send a follow-up message to continue.`
}

type PostOutcome = "ok" | "refused" | "failed"

/**
 * Normalizes a terminal `error` event payload so it always conforms to Compass's
 * strict callback schema (`code` in WORKER_REPORTED | AWAITING_USER | MAX_TURNS,
 * `message` <= 4000 chars). Non-enumerated harness codes (such as `ACP_ERROR` or
 * `AUTH_REQUIRED`) are mapped to `WORKER_REPORTED` while preserving the original
 * code in `message` so no context is lost and the callback never 400s.
 */
export function normalizeTerminalErrorPayload(payload: unknown): Record<string, unknown> {
  const base: Record<string, unknown> =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>) }
      : { message: typeof payload === "string" ? payload : "The agent reported an error." }

  let message = typeof base.message === "string" ? base.message : undefined
  const rawCode = base.code
  if (rawCode !== undefined) {
    if (typeof rawCode === "string" && ALLOWED_ERROR_CALLBACK_CODES.has(rawCode)) {
      base.code = rawCode
    } else {
      const codeLabel = typeof rawCode === "string" ? rawCode.trim() : String(rawCode)
      base.code = "WORKER_REPORTED"
      if (codeLabel) {
        const trimmedMsg = message?.trim() ?? ""
        const alreadyTagged =
          trimmedMsg.startsWith(`${codeLabel}:`) || trimmedMsg.startsWith(`[${codeLabel}]`)
        if (!trimmedMsg) {
          message = `[${codeLabel}] The agent reported an error.`
        } else if (!alreadyTagged) {
          message = `[${codeLabel}] ${trimmedMsg}`
        }
      }
    }
  }

  if (message !== undefined) {
    base.message = message.length > MAX_ERROR_MESSAGE_CHARS ? message.slice(0, MAX_ERROR_MESSAGE_CHARS) : message
  }
  return base
}

export class RunReporter {
  private queue: OutboundEvent[] = []
  private nextSeq = 1
  private flushing: Promise<void> = Promise.resolve()
  private timer: NodeJS.Timeout | undefined
  private heartbeat: NodeJS.Timeout | undefined
  private dropped = 0
  private fastPolling = false
  private listeners = new Set<() => void>()
  /** Set when the server reports this run already terminal — the agent should stop. */
  canceledStatus: string | undefined
  /** Latest interactive question snapshots echoed by `/heartbeat`. */
  latestQuestions: HeartbeatQuestionSnapshot[] = []
  /** Latest run `deadlineAt` ISO timestamp echoed by `/heartbeat`. */
  latestDeadlineAt: string | undefined

  private readonly eventsUrl: string
  private readonly heartbeatUrl: string
  private readonly headers: Record<string, string>
  private readonly heartbeatMs: number
  private readonly note: (message: string) => void

  // Fields are declared and assigned explicitly rather than via TypeScript
  // parameter properties (`constructor(private readonly x: string)`). This file is
  // executed as `node entry.ts` inside the sandbox, where Node only *erases*
  // types; parameter properties need real codegen, so they abort the process at
  // load with ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX before a single heartbeat goes
  // out. Keep every construct in this file strip-only safe — see the guard in
  // __tests__/agent-entry-scripts.test.ts.
  constructor(
    eventsUrl: string,
    heartbeatUrl: string,
    headers: Record<string, string>,
    heartbeatMs: number,
    note: (message: string) => void,
  ) {
    this.eventsUrl = eventsUrl
    this.heartbeatUrl = heartbeatUrl
    this.headers = headers
    this.heartbeatMs = heartbeatMs
    this.note = note
  }

  private scheduleHeartbeatInterval() {
    if (this.heartbeat) clearInterval(this.heartbeat)
    const intervalMs = this.fastPolling ? Math.min(this.heartbeatMs, FAST_HEARTBEAT_MS) : this.heartbeatMs
    this.heartbeat = setInterval(() => {
      void this.sendHeartbeat()
    }, intervalMs)
    // The interval must never be the reason the process stays alive.
    this.heartbeat.unref?.()
  }

  private notifyListeners() {
    for (const listener of [...this.listeners]) {
      listener()
    }
  }

  start() {
    this.scheduleHeartbeatInterval()
  }

  /**
   * Switches between the 15s idle heartbeat and 2s interactive polling while the
   * worker is paused inside `AskUserQuestion` (or `threads_wait` in Phase 4).
   */
  setFastPolling(enabled: boolean) {
    if (this.fastPolling === enabled) return
    this.fastPolling = enabled
    if (this.heartbeat) {
      this.scheduleHeartbeatInterval()
    }
    if (enabled) {
      void this.sendHeartbeat()
    }
  }

  /** Resolves as soon as the next heartbeat response lands (or after `timeoutMs`). */
  waitForHeartbeatUpdate(timeoutMs: number): Promise<void> {
    if (this.canceledStatus) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        this.listeners.delete(done)
        resolve()
      }
      const timeout = setTimeout(done, timeoutMs)
      timeout.unref?.()
      this.listeners.add(done)
    })
  }

  enqueue(type: RunEventType, payload: unknown) {
    let serialized = payload
    const bytes = Buffer.byteLength(JSON.stringify(payload ?? null), "utf8")
    if (bytes > MAX_EVENT_BYTES) serialized = { truncated: true, type, bytes }
    this.queue.push({ seq: this.nextSeq++, type, payload: serialized })
    if (this.queue.length > MAX_BACKLOG) {
      // Drop from the head: the tail is what a watching user is reading, and a
      // backlog this deep means Compass has been unreachable for a while.
      this.dropped += this.queue.length - MAX_BACKLOG
      this.queue = this.queue.slice(this.queue.length - MAX_BACKLOG)
    }
    if (this.queue.length >= FLUSH_EVENT_COUNT) {
      void this.flush()
      return
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        void this.flush()
      }, FLUSH_INTERVAL_MS)
      this.timer.unref?.()
    }
  }

  /** Serialized so two flushes cannot interleave and reorder sequences. */
  flush(attempts = 2): Promise<void> {
    this.flushing = this.flushing.then(() => this.drain(attempts)).catch(() => {})
    return this.flushing
  }

  private takeBatch(): OutboundEvent[] {
    const batch: OutboundEvent[] = []
    let bytes = 0
    while (this.queue.length > 0 && batch.length < FLUSH_EVENT_COUNT) {
      const next = this.queue[0]!
      const size = Buffer.byteLength(JSON.stringify(next), "utf8")
      if (batch.length > 0 && bytes + size > MAX_BATCH_BYTES) break
      batch.push(next)
      bytes += size
      this.queue.shift()
    }
    return batch
  }

  private async drain(attempts: number) {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    while (this.queue.length > 0) {
      const batch = this.takeBatch()
      if (batch.length === 0) break
      const outcome = await this.post(this.eventsUrl, { events: batch }, attempts)
      if (outcome === "failed") {
        // Put them back at the head so ordering survives a transient failure.
        this.queue = [...batch, ...this.queue]
        return
      }
    }
    if (this.dropped > 0) {
      this.note(`dropped ${this.dropped} event(s) after the backlog cap was reached`)
      this.dropped = 0
    }
  }

  private async post(url: string, body: unknown, attempts: number): Promise<PostOutcome> {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { ...this.headers, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        if (response.ok) {
          const data = (await response.json().catch(() => null)) as { status?: string } | null
          // 4xx other than 409 means retrying cannot help: a revoked token, a
          // finished run, or a batch the server will never accept.
          if (data?.status && data.status !== "QUEUED" && data.status !== "RUNNING") {
            this.canceledStatus = data.status
            this.notifyListeners()
          }
          return "ok"
        }
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          this.canceledStatus = `HTTP_${response.status}`
          this.note(`callback rejected with ${response.status}; giving up on this channel`)
          this.notifyListeners()
          return "failed"
        }
        if (response.status >= 400 && response.status < 500 && response.status !== 409 && response.status !== 429) {
          this.note(`callback refused with ${response.status}; dropping batch`)
          return "refused"
        }
        this.note(`callback attempt ${attempt} failed with ${response.status}`)
      } catch (error) {
        this.note(`callback attempt ${attempt} threw: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
    }
    return "failed"
  }

  private async sendHeartbeat() {
    try {
      const response = await fetch(this.heartbeatUrl, { method: "POST", headers: this.headers })
      if (!response.ok) {
        if (response.status === 401 || response.status === 404) {
          this.canceledStatus = `HTTP_${response.status}`
          this.notifyListeners()
        }
        return
      }
      const data = (await response.json().catch(() => null)) as {
        status?: string
        deadlineAt?: string
        questions?: HeartbeatQuestionSnapshot[]
      } | null
      if (data?.status && data.status !== "QUEUED" && data.status !== "RUNNING") {
        this.canceledStatus = data.status
      }
      if (typeof data?.deadlineAt === "string") {
        this.latestDeadlineAt = data.deadlineAt
      }
      if (Array.isArray(data?.questions)) {
        this.latestQuestions = data.questions
      }
      this.notifyListeners()
    } catch {
      // A missed heartbeat is not itself fatal; the sweeper's margin covers
      // several of them, and event batches also refresh the heartbeat.
    }
  }

  /**
   * Deliver the terminal event and stop.
   *
   * Flushes queued non-terminal events first so a bad intermediate event cannot
   * poison the terminal batch, normalizes `error` payloads to the strict callback
   * schema, and — if the server still refuses the terminal payload with 4xx —
   * sends a minimal guaranteed-valid `WORKER_REPORTED` error event so the run
   * finalizes cleanly instead of hanging until `HEARTBEAT_STALE`.
   */
  async finish(type: "result" | "error", payload: unknown): Promise<boolean> {
    if (this.heartbeat) clearInterval(this.heartbeat)
    if (this.canceledStatus) {
      this.note(`run already terminal (${this.canceledStatus}); not reporting ${type}`)
      return true
    }

    // Drain any buffered intermediate events first so they cannot taint the terminal batch.
    if (this.queue.length > 0) {
      await this.flush(2)
    } else {
      await this.flushing
    }
    if (this.canceledStatus) {
      this.note(`run already terminal (${this.canceledStatus}); not reporting ${type}`)
      return true
    }

    const terminalPayload = type === "error" ? normalizeTerminalErrorPayload(payload) : payload
    const terminalEvent: OutboundEvent = { seq: this.nextSeq++, type, payload: terminalPayload }
    const outcome = await this.post(this.eventsUrl, { events: [terminalEvent] }, 5)
    if (outcome === "ok" || this.canceledStatus) {
      return true
    }

    if (outcome === "refused") {
      const rawMessage =
        terminalPayload &&
        typeof terminalPayload === "object" &&
        "message" in terminalPayload &&
        typeof (terminalPayload as { message?: unknown }).message === "string"
          ? (terminalPayload as { message: string }).message
          : ""
      const fallbackMessage = (
        rawMessage
          ? `Worker terminal ${type} callback was refused; original detail: ${rawMessage}`
          : `Worker terminal ${type} callback was refused by server.`
      ).slice(0, MAX_ERROR_MESSAGE_CHARS)
      this.note(`terminal ${type} callback refused; sending minimal WORKER_REPORTED fallback`)
      const fallbackEvent: OutboundEvent = {
        seq: this.nextSeq++,
        type: "error",
        payload: { message: fallbackMessage, code: "WORKER_REPORTED" },
      }
      const fallbackOutcome = await this.post(this.eventsUrl, { events: [fallbackEvent] }, 3)
      if (fallbackOutcome === "ok" || this.canceledStatus) {
        return true
      }
    }

    this.note(`failed to deliver terminal ${type} callback; run may require sweeper recovery`)
    return false
  }
}
