/**
 * An in-process stand-in for a sandbox's run server, speaking wire protocol v1 as documented in lib/agent-run-channel.ts:
 * hello, ev replay from `from`, ack, hb, cancel, epoch fencing (4000 / 4001), refused credentials (4002), a gap (4003) and
 * finished (4100). Built on `ws`, so the tailer is exercised over a real socket.
 */
import type { AddressInfo } from "node:net"
import { WebSocketServer, type WebSocket } from "ws"

export const FAKE_SECRET = "s".repeat(40)

type StoredEvent = { seq: number; type: string; payload: unknown }

export class FakeRunServer {
  private wss!: WebSocketServer
  events: StoredEvent[] = []
  firstSeq = 1
  epoch = 0
  conn: WebSocket | null = null
  acked = 0
  finished = false
  cancels: string[] = []
  /** The `from` and `epoch` of every connection attempt, in order. */
  connects: { epoch: number; from: number; runId: string }[] = []
  private hb: NodeJS.Timeout | undefined

  constructor(private readonly heartbeatMs = 30) {}

  get port() {
    return (this.wss.address() as AddressInfo).port
  }

  get endpoint() {
    return { url: `ws://127.0.0.1:${this.port}/run`, headers: { "x-sandbox-secret": FAKE_SECRET } }
  }

  async start() {
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1" })
    await new Promise<void>((resolve) => this.wss.once("listening", () => resolve()))
    this.wss.on("connection", (ws, req) => this.onConnection(ws, req.url ?? "/", req.headers["x-sandbox-secret"]))
  }

  async stop() {
    clearInterval(this.hb)
    for (const client of this.wss.clients) client.terminate()
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
  }

  /** The sandbox's agent process publishes an event; it is sent live if the app is connected. */
  publish(seq: number, type: string, payload: unknown = {}) {
    if (seq <= (this.events.at(-1)?.seq ?? 0)) return
    this.events.push({ seq, type, payload })
    if (type === "result" || type === "error") this.finished = true
    if (this.conn?.readyState === 1) this.conn.send(JSON.stringify({ v: 1, t: "ev", seq, type, payload }))
  }

  /** The sandbox discards events below `seq` (memory pressure): a client resuming before it is told 4003. */
  dropBefore(seq: number) {
    this.events = this.events.filter((e) => e.seq >= seq)
    this.firstSeq = seq
  }

  /** The connection just goes away (a suspend): the client sees 1006. */
  dropConnection() {
    this.conn?.terminate()
  }

  /** Stop sending anything at all, heartbeats included, without closing (a hung connection). */
  goSilent() {
    clearInterval(this.hb)
  }

  private onConnection(ws: WebSocket, rawUrl: string, secret: string | string[] | undefined) {
    const url = new URL(rawUrl, "http://run")
    const runId = url.searchParams.get("runId") ?? ""
    const epoch = Number(url.searchParams.get("epoch") ?? "0")
    const from = Number(url.searchParams.get("from") ?? "0")
    this.connects.push({ epoch, from, runId })
    if (secret !== FAKE_SECRET) return ws.close(4002, "bad secret")
    if (epoch < this.epoch) return ws.close(4001, "stale epoch")
    if (this.conn && this.conn.readyState === 1) this.conn.close(4000, "superseded")
    this.epoch = epoch
    this.conn = ws
    ws.send(JSON.stringify({ v: 1, t: "hello", runId, epoch, firstSeq: this.firstSeq, lastSeq: this.events.at(-1)?.seq ?? 0, state: this.finished ? "finished" : "running" }))
    if (from < this.firstSeq - 1) return ws.close(4003, "gap")
    for (const e of this.events) if (e.seq > from) ws.send(JSON.stringify({ v: 1, t: "ev", ...e }))
    this.acked = Math.max(this.acked, from)
    if (this.finished && from >= (this.events.at(-1)?.seq ?? 0)) return ws.close(4100, "finished")
    clearInterval(this.hb)
    this.hb = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ v: 1, t: "hb", ts: Date.now() })), this.heartbeatMs)
    ws.on("close", () => {
      if (this.conn === ws) this.conn = null
    })
    ws.on("error", () => {})
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as { t?: string; seq?: number; reason?: string }
      if (msg.t === "ack" && Number.isInteger(msg.seq)) {
        this.acked = Math.max(this.acked, msg.seq!)
        if (this.finished && this.acked >= (this.events.at(-1)?.seq ?? 0)) ws.close(4100, "finished")
      } else if (msg.t === "cancel") this.cancels.push(String(msg.reason ?? ""))
    })
  }
}
