/**
 * The preview proxy engine. Turns an incoming browser request, plain HTTP or a WebSocket upgrade, into bytes on a tunnel to the app
 * an agent started inside a sandbox, and back.
 *
 * LIBRARY ONLY. Nothing imports this yet: it needs a host (an HTTP server calling `createPreviewProxy`) and a sandbox that serves the tunnel.
 *
 * The tunnel contract it speaks (the sandbox side is provider specific and not part of this module):
 *  - The sandbox publishes a run channel endpoint (`RunChannelEndpoint`, lib/sandbox-provider.ts) whose URL path ends in `/run`.
 *    The tunnel is the sibling WebSocket `/tunnel?port=<n>` on the same host, opened with the same credential headers.
 *  - Once the sandbox has connected to 127.0.0.1:<port> inside the sandbox it sends one text frame `{"t":"ready"}`; from then on binary frames
 *    in both directions are the raw TCP bytes.
 *  - It refuses by closing with one of TUNNEL_CLOSE (bad port, nothing listening, too many tunnels, failed).
 *
 * It knows nothing about who may look or which sandbox: the host passes `resolve`, which authenticates the request and names the sandbox
 * endpoint and port, or returns null. Every byte the browser receives comes from the previewed app, which is untrusted, so responses are only
 * rewritten where the framing policy needs it.
 */

import http, { type IncomingMessage, type ServerResponse } from "node:http"
import { Duplex } from "node:stream"
import type { Socket } from "node:net"
import WebSocket from "ws"
import type { RunChannelEndpoint } from "@/lib/sandbox-provider"
/** Opens a WebSocket with the edge credentials as headers. Injectable so tests can substitute one. */
export type OpenChannelSocket = (url: string, headers: Record<string, string>) => WebSocket
const defaultOpenSocket: OpenChannelSocket = (url, headers) => new WebSocket(url, { headers, handshakeTimeout: 20_000, maxPayload: 16 * 1024 * 1024 })

export type PreviewTarget = { endpoint: RunChannelEndpoint; port: number }
/** A resolved request that is answered with a readable page instead of being tunnelled (e.g. a preview that is paused). */
export type PreviewNotice = { notice: { status: number; title: string; detail: string } }
export type ResolveTarget = (req: IncomingMessage) => Promise<PreviewTarget | PreviewNotice | null>

export const TUNNEL_CLOSE = Object.freeze({ BAD_PORT: 4400, NO_LISTENER: 4404, TOO_MANY: 4429, FAILED: 4500 })

/** A byte stream over a tunnel WebSocket that http.request can use as its socket. */
class TunnelSocket extends Duplex {
  constructor(private readonly ws: WebSocket) {
    super()
    ws.on("message", (data, binary) => {
      if (binary && !this.push(data as Buffer)) ws.pause()
    })
    ws.on("close", () => this.push(null))
    ws.on("error", (error) => this.destroy(error))
  }
  _read() {
    this.ws.resume()
  }
  _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void) {
    if (this.ws.readyState !== WebSocket.OPEN) return callback(new Error("tunnel closed"))
    this.ws.send(chunk, { binary: true }, (error) => callback(error ?? null))
  }
  _final(callback: () => void) {
    // The app closes its half when it is done; closing ours tears the tunnel down, which is what end() means here.
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(1000, "done")
    callback()
  }
  _destroy(error: Error | null, callback: (error: Error | null) => void) {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate()
    callback(error)
  }
  // The few net.Socket methods the HTTP client calls.
  setTimeout() { return this }
  setNoDelay() { return this }
  setKeepAlive() { return this }
  ref() { return this }
  unref() { return this }
}

export class TunnelOpenError extends Error {
  constructor(message: string, readonly code: number | "timeout" | "error") {
    super(message)
  }
}

/** Opens a tunnel to `port` in the sandbox behind `endpoint` and resolves once the sandbox says it is connected. */
export function openTunnel(target: PreviewTarget, opts: { openSocket?: OpenChannelSocket; timeoutMs?: number } = {}): Promise<TunnelSocket> {
  // Defence in depth: the sandbox refuses a bad port too (TUNNEL_CLOSE.BAD_PORT), but this module must not send the endpoint's credential headers anywhere,
  // or ask for anything, that the contract above does not describe. Same rules as PortTunnelTarget (lib/sandbox-port-tunnel.ts).
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) return Promise.reject(new TunnelOpenError("invalid port", TUNNEL_CLOSE.BAD_PORT))
  let url: URL
  try {
    url = new URL(target.endpoint.url)
  } catch {
    return Promise.reject(new TunnelOpenError("invalid sandbox endpoint", "error"))
  }
  if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol) || !/\/run$/.test(url.pathname) || url.username || url.password) {
    return Promise.reject(new TunnelOpenError("invalid sandbox endpoint", "error"))
  }
  url.pathname = url.pathname.replace(/\/run$/, "/tunnel")
  url.search = ""
  url.searchParams.set("port", String(target.port))
  const ws = (opts.openSocket ?? defaultOpenSocket)(url.toString(), target.endpoint.headers)
  return new Promise<TunnelSocket>((resolve, reject) => {
    const timer = setTimeout(() => fail(new TunnelOpenError("the sandbox did not answer", "timeout")), opts.timeoutMs ?? 15_000)
    const fail = (error: TunnelOpenError) => {
      clearTimeout(timer)
      ws.removeAllListeners()
      ws.on("error", () => {})
      try { ws.terminate() } catch { /* already gone */ }
      reject(error)
    }
    ws.once("error", (error) => fail(new TunnelOpenError(error.message, "error")))
    ws.once("close", (code, reason) => fail(new TunnelOpenError(reason.toString() || `closed ${code}`, code)))
    ws.on("message", function onFirst(data, binary) {
      if (binary) return
      let frame: { t?: string }
      try { frame = JSON.parse(data.toString()) } catch { return }
      if (frame.t !== "ready") return
      clearTimeout(timer)
      ws.off("message", onFirst)
      ws.removeAllListeners("close")
      ws.removeAllListeners("error")
      resolve(new TunnelSocket(ws))
    })
  })
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"])

export type PreviewProxyOptions = {
  resolve: ResolveTarget
  /** Origins allowed to put the preview in a frame (the Compass origin). Empty = no CSP is added. */
  frameAncestors?: string[]
  openSocket?: OpenChannelSocket
  /** Scheme the browser used to reach the proxy, for addresses the app writes into a response. Deployed previews are https (TLS ends at the load balancer); only a localhost preview domain is http. */
  publicProtocol?: "https" | "http"
  /** Cap on how long a request may wait for its response headers. Streaming bodies are not limited. */
  headersTimeoutMs?: number
  log?: (event: string, fields: Record<string, unknown>) => void
}

function errorPage(res: ServerResponse, status: number, title: string, detail: string) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:14px system-ui;margin:3rem;max-width:36rem"><h1 style="font-size:1.1rem">${title}</h1><p>${detail}</p>`
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
  res.end(body)
}

/**
 * The `Content-Security-Policy` the browser gets for a previewed page: the app's own policy MINUS every `frame-ancestors` directive, PLUS ours, as ONE value.
 *
 * Why not just add ours next to the app's: a browser enforces every CSP it receives and a framing is allowed only if EVERY policy allows it. An app that sends
 * `frame-ancestors 'self'` (Next.js apps with security headers do, Compass itself since 2026-11-11) would still block Compass from framing the preview even
 * though the proxy added `frame-ancestors <Compass>` beside it. The app's other directives (script-src, connect-src, ...) are kept untouched.
 *
 * `upstream` is what the app sent: a string (Node joins repeated headers with ", ", which is how a CSP carries several policies) or a list.
 * A comma inside a directive value (a `report-uri` with a comma in its path) would be re-spaced; that does not change what the URL means to a browser.
 */
export function framingPolicy(upstream: string | string[] | undefined, ancestors: string[]): string {
  const values = Array.isArray(upstream) ? upstream : upstream ? [upstream] : []
  const kept = values
    .flatMap((value) => value.split(","))
    .map((policy) => policy.split(";").map((directive) => directive.trim()).filter((directive) => directive && !/^frame-ancestors(\s|$)/i.test(directive)).join("; "))
    .filter(Boolean)
  const ours = `frame-ancestors ${ancestors.join(" ")}`
  if (kept.length === 0) return ours
  kept[kept.length - 1] += `; ${ours}`
  return kept.join(", ")
}

function describeFailure(error: unknown): { status: number; title: string; detail: string } {
  if (error instanceof TunnelOpenError) {
    if (error.code === TUNNEL_CLOSE.NO_LISTENER) return { status: 502, title: "Nothing is running yet", detail: "The sandbox is up, but no app is listening on that port. Ask the agent to start the dev server, then reload." }
    if (error.code === "timeout") return { status: 504, title: "The sandbox did not answer", detail: "It may still be waking up. Try again in a few seconds." }
    if (error.code === TUNNEL_CLOSE.BAD_PORT) return { status: 400, title: "That port can't be previewed", detail: "Only ports of the app the agent started can be opened." }
  }
  return { status: 502, title: "Can't reach the sandbox", detail: "The connection to the sandbox failed. Try again in a few seconds." }
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** `https://<public host>/x` becomes `http://localhost:<port>/x`: the app is told every address it sees is its own. */
function toLocal(value: string, outside: string, port: number): string {
  return value.replace(new RegExp(`^https?://${escapeRegExp(outside)}`, "i"), `http://localhost:${port}`)
}

/** The reverse, for addresses the app writes into a response (Location, CORS): the browser must see the public origin. */
function toPublic(value: string, outside: string, port: number, protocol: "https" | "http"): string {
  return value.replace(new RegExp(`^https?://(?:localhost|127\\.0\\.0\\.1):${port}(?![0-9])`, "i"), `${protocol}://${outside}`)
}

/**
 * Rewrites the request head so the app sees one consistent identity: it is a local dev server being used on localhost. Host, Origin, Referer and the
 * forwarded headers all say so. Mixing them (a localhost Origin beside a public x-forwarded-host) is what makes a framework's own CSRF check refuse
 * the request: Next.js rejects a Server Action when the two disagree. The matching rewrite of addresses in the RESPONSE is in toPublic.
 */
function upstreamHeaders(req: IncomingMessage, port: number): http.OutgoingHttpHeaders {
  const outside = req.headers.host ?? ""
  const headers: http.OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(name) && !(name === "upgrade")) continue
    headers[name] = value
  }
  const local = `localhost:${port}`
  headers.host = local
  if (outside) {
    for (const name of ["origin", "referer"] as const) {
      const value = headers[name]
      if (typeof value === "string") headers[name] = toLocal(value, outside, port)
    }
  }
  headers["x-forwarded-host"] = local
  headers["x-forwarded-proto"] = "http"
  return headers
}

export function createPreviewProxy(opts: PreviewProxyOptions) {
  const log = opts.log ?? (() => {})
  const frameAncestors = opts.frameAncestors ?? []
  const publicProtocol = opts.publicProtocol ?? "https"

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Watch the browser from the first moment: it can leave while we resolve or open the tunnel, and a tunnel opened for a request nobody waits for
    // would otherwise live until the app closes it (for a long-poll or event stream, never).
    let clientGone = false
    let tunnel: TunnelSocket | undefined
    let headersTimer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      clearTimeout(headersTimer)
      tunnel?.destroy()
    }
    res.once("close", () => {
      clientGone = true
      cleanup()
    })
    let resolved: PreviewTarget | PreviewNotice | null
    try {
      resolved = await opts.resolve(req)
    } catch (error) {
      log("resolve_failed", { message: error instanceof Error ? error.message : String(error) })
      return errorPage(res, 502, "Can't reach the sandbox", "Something went wrong looking up this preview.")
    }
    if (!resolved) return errorPage(res, 404, "Not found", "This preview link is not valid or has expired.")
    if ("notice" in resolved) return errorPage(res, resolved.notice.status, resolved.notice.title, resolved.notice.detail)
    const target = resolved
    if (clientGone) return

    let opening: TunnelSocket
    try {
      opening = await openTunnel(target, { openSocket: opts.openSocket })
    } catch (error) {
      const f = describeFailure(error)
      log("tunnel_failed", { port: target.port, reason: error instanceof Error ? error.message : String(error) })
      return errorPage(res, f.status, f.title, f.detail)
    }
    if (clientGone) {
      opening.destroy()
      return
    }
    tunnel = opening
    const socketForApp = opening

    // One tunnel per request. `agent: false` would ignore createConnection, so give the request an agent that hands out the tunnel.
    const agent = new http.Agent({ keepAlive: false, maxSockets: 1 })
    agent.createConnection = () => socketForApp as unknown as Socket
    const upstream = http.request({
      agent,
      method: req.method,
      path: req.url,
      headers: upstreamHeaders(req, target.port),
      setHost: false,
    })
    // The wait for response headers starts once the request has been sent in full: a large upload must not be cut off by it.
    let responded = false
    upstream.once("finish", () => {
      if (responded || clientGone) return
      headersTimer = setTimeout(() => upstream.destroy(new Error("headers timeout")), opts.headersTimeoutMs ?? 60_000)
    })
    upstream.on("response", (up) => {
      responded = true
      clearTimeout(headersTimer)
      const headers: Record<string, http.OutgoingHttpHeader | undefined> = {}
      for (const [name, value] of Object.entries(up.headers)) {
        if (HOP_BY_HOP.has(name)) continue
        // Only dropped when we replace it with our own frame-ancestors; with none configured the app's own framing policy stays in force.
        if (name === "x-frame-options" && frameAncestors.length > 0) continue
        // An address the app wrote for itself (a redirect to http://localhost:3000/x, a CORS allow-origin) must point at what the browser can reach.
        const outside = req.headers.host ?? ""
        headers[name] = outside && (name === "location" || name === "access-control-allow-origin") && typeof value === "string" ? toPublic(value, outside, target.port, publicProtocol) : value
      }
      // ONE Content-Security-Policy header: the app's, without its own frame-ancestors, plus Compass's (see framingPolicy).
      if (frameAncestors.length > 0) {
        const existing = headers["content-security-policy"]
        headers["content-security-policy"] = framingPolicy(existing === undefined ? undefined : Array.isArray(existing) ? existing.map(String) : String(existing), frameAncestors)
      }
      headers["x-content-type-options"] = "nosniff"
      res.writeHead(up.statusCode ?? 502, up.statusMessage, headers)
      up.pipe(res)
      up.on("error", () => res.destroy())
    })
    upstream.on("error", (error) => {
      log("upstream_error", { port: target.port, message: error.message })
      errorPage(res, 502, "The app did not respond", "The app closed the connection before answering. Check its output and reload.")
      cleanup()
    })
    req.on("aborted", () => upstream.destroy())
    req.pipe(upstream)
  }

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // The http server detaches its own 'error' listener from an upgraded socket, so a reset while we are still resolving would be an uncaught
    // exception in the host process. Listen from the first moment, and do not open a tunnel for a browser that is already gone.
    let gone = socket.destroyed
    let tunnel: TunnelSocket | undefined
    const close = () => {
      gone = true
      tunnel?.destroy()
      socket.destroy()
    }
    socket.on("close", close)
    socket.on("error", close)
    const refuse = (status: number, text: string) => {
      if (gone) return
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    let resolved: PreviewTarget | PreviewNotice | null
    try {
      resolved = await opts.resolve(req)
    } catch {
      return refuse(502, "Bad Gateway")
    }
    if (!resolved) return refuse(404, "Not Found")
    if ("notice" in resolved) return refuse(resolved.notice.status, "Unavailable")
    const target = resolved
    if (gone) return
    let opened: TunnelSocket
    try {
      opened = await openTunnel(target, { openSocket: opts.openSocket })
    } catch (error) {
      return refuse(describeFailure(error).status, "Bad Gateway")
    }
    if (gone) {
      opened.destroy()
      return
    }
    tunnel = opened
    // Replay the browser's upgrade request, addressed to the app, then let the two sockets talk directly.
    const headers = upstreamHeaders(req, target.port)
    headers.connection = "Upgrade"
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (const [name, value] of Object.entries(headers)) {
      for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) lines.push(`${name}: ${String(v)}`)
    }
    opened.write(`${lines.join("\r\n")}\r\n\r\n`)
    if (head.length > 0) opened.write(head)
    opened.pipe(socket)
    socket.pipe(opened)
    opened.on("close", close)
    opened.on("error", close)
  }

  return { handleRequest, handleUpgrade }
}
