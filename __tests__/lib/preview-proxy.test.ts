// @vitest-environment node
/**
 * The preview proxy engine, with the sandbox mocked out.
 *
 * Everything behind the proxy is in memory: `openSocket` is replaced by a fake tunnel WebSocket that speaks the tunnel protocol
 * (lib/preview-proxy.ts header) and hands the bytes to an in-process `http.Server` over a Duplex, standing in for the app an agent
 * started in a sandbox. No sandbox, no run server, no child process and no network beyond one ephemeral loopback listener for the
 * browser-facing side (the proxy is driven exactly as a host would, with `fetch` and a `ws` client).
 */
import http from "node:http"
import net from "node:net"
import { EventEmitter } from "node:events"
import { Duplex } from "node:stream"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import WebSocket, { WebSocketServer } from "ws"
import { createPreviewProxy, framingPolicy, openTunnel, TUNNEL_CLOSE, TunnelOpenError, type OpenChannelSocket } from "@/lib/preview-proxy"

const SECRET = "p".repeat(40)
const APP_PORT = 3000
const RUN_URL = "wss://sandbox.example/run"
const BROWSER_PORT = () => (proxyServer.address() as net.AddressInfo).port

/** The app's end of a tunnel: what a TCP connection to the dev server looks like to `http.Server`. */
class AppSocket extends Duplex {
  remoteAddress = "127.0.0.1"
  constructor(private readonly toProxy: (chunk: Buffer) => void, private readonly onClosed: () => void) {
    super()
  }
  _read() {}
  _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void) {
    this.toProxy(Buffer.from(chunk))
    callback()
  }
  _final(callback: () => void) {
    callback()
  }
  _destroy(error: Error | null, callback: (error: Error | null) => void) {
    this.onClosed()
    callback(error)
  }
  // The few net.Socket methods http.Server and ws call.
  setTimeout() { return this }
  setNoDelay() { return this }
  setKeepAlive() { return this }
  ref() { return this }
  unref() { return this }
}

/** A stand-in for the `ws` WebSocket the proxy opens to the sandbox; only the surface lib/preview-proxy.ts touches. */
class FakeTunnelWs extends EventEmitter {
  readyState: number = WebSocket.CONNECTING
  readonly app: AppSocket
  constructor(appServer: http.Server) {
    super()
    this.app = new AppSocket(
      (chunk) => this.readyState === WebSocket.OPEN && this.emit("message", chunk, true),
      () => this.finish(1000, "upstream closed")
    )
    appServer.emit("connection", this.app)
  }
  ready() {
    this.readyState = WebSocket.OPEN
    this.emit("message", Buffer.from(JSON.stringify({ v: 1, t: "ready" })), false)
  }
  /** The sandbox refuses: closes with a code and reason, as the real tunnel handler does. */
  refuse(code: number, reason: string) {
    this.finish(code, reason)
  }
  send(data: Buffer, _opts: unknown, callback?: (error?: Error) => void) {
    this.app.push(Buffer.from(data))
    callback?.()
  }
  close(code = 1000, reason = "") {
    this.finish(code, reason)
  }
  terminate() {
    this.finish(1006, "")
  }
  pause() {}
  resume() {}
  private finish(code: number, reason: string) {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.app.push(null)
    this.app.destroy()
    queueMicrotask(() => this.emit("close", code, Buffer.from(reason)))
  }
}

type Opened = { url: string; headers: Record<string, string> }
let opened: Opened[]
let listening: Set<number>
let silent: boolean
let app: http.Server
let appWss: WebSocketServer
let proxyServer: http.Server
let resolved: { endpoint: { url: string; headers: Record<string, string> }; port: number } | null
let openSocket: OpenChannelSocket

beforeEach(async () => {
  opened = []
  listening = new Set([APP_PORT])
  silent = false

  app = http.createServer((req, res) => {
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "x-frame-options": "DENY", "content-security-policy": "default-src 'self'" })
      res.write("data: 1\n\n")
      setTimeout(() => res.end("data: 2\n\n"), 20)
      return
    }
    if (req.url === "/self-framed") {
      // What a Next.js app with security headers sends: it may only be framed by itself.
      res.writeHead(200, { "content-type": "text/html", "content-security-policy": "default-src 'self'; frame-ancestors 'self'; script-src 'self' 'nonce-abc'" })
      return res.end("<h1>app</h1>")
    }
    if (req.url === "/two-policies") {
      // Two CSP headers (Node joins them with ", "), the second one forbidding all framing.
      res.setHeader("content-security-policy", ["img-src 'self'; frame-ancestors 'self'", "frame-ancestors 'none'; connect-src 'self'"])
      res.writeHead(200, { "content-type": "text/html" })
      return res.end("<h1>app</h1>")
    }
    if (req.url === "/hang") return // never answers: the request stays open until someone tears the tunnel down
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/landed" })
      return res.end()
    }
    if (req.url === "/redirect-absolute") {
      // What a framework does when it builds a URL from the host it was reached on.
      res.writeHead(302, { location: `http://localhost:${APP_PORT}/landed?x=1` })
      return res.end()
    }
    if (req.url === "/cors") {
      res.writeHead(200, { "access-control-allow-origin": req.headers.origin ?? "*", "content-type": "text/plain" })
      return res.end("cors")
    }
    if (req.url === "/server-action" && req.method === "POST") {
      // Next.js refuses a Server Action when the Origin host and the (forwarded) host disagree.
      const originHost = req.headers.origin ? new URL(req.headers.origin).host : null
      const host = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host
      res.writeHead(originHost === host ? 200 : 403, { "content-type": "text/plain" })
      return res.end(originHost === host ? "action ok" : `invalid server action request: origin ${originHost} vs host ${host}`)
    }
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      res.setHeader("content-type", "application/json")
      res.setHeader("x-frame-options", "SAMEORIGIN")
      res.setHeader("set-cookie", "sid=abc; Path=/")
      res.end(JSON.stringify({ method: req.method, url: req.url, host: req.headers.host, origin: req.headers.origin, fwdHost: req.headers["x-forwarded-host"], cookie: req.headers.cookie ?? null, body }))
    })
  })
  appWss = new WebSocketServer({ noServer: true })
  app.on("upgrade", (req, socket, head) => appWss.handleUpgrade(req, socket, head, (s) => appWss.emit("connection", s, req)))
  appWss.on("connection", (s, req) => {
    s.send(`hello host=${req.headers.host}`)
    s.on("message", (m) => s.send(`echo:${m}`))
  })

  // The sandbox: checks the credential, refuses a port nothing listens on, otherwise connects the tunnel to the in-memory app.
  openSocket = (url, headers) => {
    opened.push({ url, headers })
    const ws = new FakeTunnelWs(app)
    queueMicrotask(() => {
      if (silent) return
      if (headers["x-sandbox-secret"] !== SECRET) return void ws.emit("error", new Error("Unexpected server response: 401"))
      const port = Number(new URL(url).searchParams.get("port"))
      if (!listening.has(port)) return ws.refuse(TUNNEL_CLOSE.NO_LISTENER, "nothing is listening")
      ws.ready()
    })
    return ws as unknown as WebSocket
  }

  resolved = { endpoint: { url: RUN_URL, headers: { "x-sandbox-secret": SECRET } }, port: APP_PORT }
  const proxy = createPreviewProxy({ resolve: async () => resolved, frameAncestors: ["https://compass.example"], openSocket })
  proxyServer = http.createServer((req, res) => void proxy.handleRequest(req, res))
  proxyServer.on("upgrade", (req, socket, head) => void proxy.handleUpgrade(req, socket, head))
  await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", () => r()))
})

afterEach(async () => {
  appWss.close()
  proxyServer.closeAllConnections?.()
  await new Promise((r) => proxyServer.close(r))
  app.closeAllConnections?.()
})

const url = (p: string) => `http://127.0.0.1:${BROWSER_PORT()}${p}`

describe("HTTP through the preview proxy", () => {
  it("opens the tunnel as the sibling of the run endpoint, on the resolved port, with the endpoint's credentials", async () => {
    await (await fetch(url("/"))).text()
    expect(opened).toHaveLength(1)
    const tunnel = new URL(opened[0]!.url)
    expect(tunnel.origin + tunnel.pathname).toBe("wss://sandbox.example/tunnel")
    expect(tunnel.searchParams.get("port")).toBe(String(APP_PORT))
    expect(opened[0]!.headers).toEqual({ "x-sandbox-secret": SECRET })
  })

  it("serves a GET, addressing the app as itself and telling it what the browser sees", async () => {
    const res = await fetch(url("/page?x=1"), { headers: { origin: `http://127.0.0.1:${BROWSER_PORT()}`, cookie: "a=b" } })
    expect(res.status).toBe(200)
    const body = await res.json()
    // one consistent identity: a local dev server used on localhost
    expect(body).toMatchObject({ method: "GET", url: "/page?x=1", host: `localhost:${APP_PORT}`, origin: `http://localhost:${APP_PORT}`, fwdHost: `localhost:${APP_PORT}`, cookie: "a=b" })
  })

  it("lets a Next.js Server Action through: the browser's Origin and the forwarded host agree", async () => {
    const res = await fetch(url("/server-action"), { method: "POST", headers: { origin: `http://127.0.0.1:${BROWSER_PORT()}`, referer: `http://127.0.0.1:${BROWSER_PORT()}/form` }, body: "a=1" })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("action ok")
  })

  it("points an absolute redirect and a CORS allow-origin back at the public address, not at localhost", async () => {
    const redirect = await fetch(url("/redirect-absolute"), { redirect: "manual" })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe(`https://127.0.0.1:${BROWSER_PORT()}/landed?x=1`)
    const cors = await fetch(url("/cors"), { headers: { origin: `http://127.0.0.1:${BROWSER_PORT()}` } })
    expect(cors.headers.get("access-control-allow-origin")).toBe(`https://127.0.0.1:${BROWSER_PORT()}`)
    // an address that is not the app's own is left alone
    const other = await fetch(url("/cors"))
    expect(other.headers.get("access-control-allow-origin")).toBe("*")
  })

  it("points those addresses at http:// when the proxy is told the preview is a localhost one", async () => {
    const local = createPreviewProxy({ resolve: async () => resolved, publicProtocol: "http", openSocket })
    const localServer = http.createServer((req, res) => void local.handleRequest(req, res))
    await new Promise<void>((r) => localServer.listen(0, "127.0.0.1", () => r()))
    try {
      const localPort = (localServer.address() as net.AddressInfo).port
      const redirect = await fetch(`http://127.0.0.1:${localPort}/redirect-absolute`, { redirect: "manual" })
      expect(redirect.headers.get("location")).toBe(`http://127.0.0.1:${localPort}/landed?x=1`)
      const cors = await fetch(`http://127.0.0.1:${localPort}/cors`, { headers: { origin: `http://127.0.0.1:${localPort}` } })
      expect(cors.headers.get("access-control-allow-origin")).toBe(`http://127.0.0.1:${localPort}`)
    } finally {
      localServer.closeAllConnections?.()
      await new Promise((r) => localServer.close(r))
    }
  })

  it("forwards a POST body and the app's cookies come back", async () => {
    const res = await fetch(url("/api"), { method: "POST", body: JSON.stringify({ hi: 1 }), headers: { "content-type": "application/json" } })
    expect((await res.json()).body).toBe('{"hi":1}')
    expect(res.headers.get("set-cookie")).toContain("sid=abc")
  })

  it("relays a streamed response and passes redirects through untouched", async () => {
    const res = await fetch(url("/stream"))
    expect(await res.text()).toBe("data: 1\n\ndata: 2\n\n")
    const redirect = await fetch(url("/redirect"), { redirect: "manual" })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe("/landed")
  })

  it("lets the preview be framed by Compass only: X-Frame-Options dropped, frame-ancestors added to the app's own CSP", async () => {
    const res = await fetch(url("/stream"))
    expect(res.headers.get("x-frame-options")).toBeNull()
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("frame-ancestors https://compass.example")
    expect(csp).toContain("default-src 'self'")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    await res.text()
    const plain = await fetch(url("/x"))
    expect(plain.headers.get("x-frame-options")).toBeNull()
    expect(plain.headers.get("content-security-policy")).toBe("frame-ancestors https://compass.example")
  })

  it("sends ONE Content-Security-Policy, and an app's own frame-ancestors 'self' no longer blocks Compass", async () => {
    // Read the raw response: fetch() would join duplicate headers into one string and hide exactly the bug.
    const headers = (path: string) =>
      new Promise<Array<[string, string]>>((resolve, reject) => {
        http.get(url(path), (res) => {
          res.resume()
          res.on("end", () => {
            const pairs: Array<[string, string]> = []
            for (let i = 0; i < res.rawHeaders.length; i += 2) pairs.push([res.rawHeaders[i]!.toLowerCase(), res.rawHeaders[i + 1]!])
            resolve(pairs)
          })
          res.on("error", reject)
        }).on("error", reject)
      })
    const csps = async (path: string) => (await headers(path)).filter(([name]) => name === "content-security-policy").map(([, value]) => value)

    const selfFramed = await csps("/self-framed")
    expect(selfFramed).toHaveLength(1)
    expect(selfFramed[0]).toBe("default-src 'self'; script-src 'self' 'nonce-abc'; frame-ancestors https://compass.example")
    // Compass is the ONLY origin allowed to frame it; the app's 'self' is gone
    expect(selfFramed[0]!.match(/frame-ancestors[^;,]*/gi)).toEqual(["frame-ancestors https://compass.example"])

    const two = await csps("/two-policies")
    expect(two).toHaveLength(1)
    expect(two[0]!.match(/frame-ancestors[^;,]*/gi)).toEqual(["frame-ancestors https://compass.example"])
    expect(two[0]).toContain("img-src 'self'")
    expect(two[0]).toContain("connect-src 'self'")
    expect(two[0]).not.toContain("'none'")
  })

  it("answers 404 when the request resolves to nothing, without opening a tunnel", async () => {
    resolved = null
    const res = await fetch(url("/"))
    expect(res.status).toBe(404)
    expect(await res.text()).toContain("not valid or has expired")
    expect(opened).toHaveLength(0)
  })

  it("shows a resolved notice (for example a paused preview) instead of tunnelling", async () => {
    const paused = createPreviewProxy({ resolve: async () => ({ notice: { status: 503, title: "Preview is paused", detail: "Wake it from Compass." } }), openSocket })
    const server = http.createServer((req, res) => void paused.handleRequest(req, res))
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`)
      expect(res.status).toBe(503)
      expect(await res.text()).toContain("Preview is paused")
      expect(opened).toHaveLength(0)
    } finally {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
  })

  it("explains a missing app with a readable 502 page, not a blank error", async () => {
    listening.delete(APP_PORT)
    const res = await fetch(url("/"))
    expect(res.status).toBe(502)
    expect(await res.text()).toContain("Nothing is running yet")
  })

  it("turns a sandbox that refuses the credential into a 502, never a hang", async () => {
    resolved = { endpoint: { url: RUN_URL, headers: { "x-sandbox-secret": "x".repeat(40) } }, port: APP_PORT }
    const res = await fetch(url("/"))
    expect(res.status).toBe(502)
  })

  it("answers 502 when resolving throws", async () => {
    const broken = createPreviewProxy({ resolve: async () => { throw new Error("lookup failed") }, openSocket })
    const server = http.createServer((req, res) => void broken.handleRequest(req, res))
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`)
      expect(res.status).toBe(502)
    } finally {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
  })
})

describe("WebSocket upgrades through the preview proxy (hot reload)", () => {
  it("carries a WebSocket end to end, with the app seeing itself as the host", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${BROWSER_PORT()}/hmr`)
    const messages: string[] = []
    ws.on("message", (m) => messages.push(m.toString()))
    await new Promise<void>((resolve, reject) => { ws.on("open", () => resolve()); ws.on("error", reject) })
    ws.send("ping")
    const deadline = Date.now() + 3000
    while (messages.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
    expect(messages).toEqual([`hello host=localhost:${APP_PORT}`, "echo:ping"])
    ws.close()
  })

  it("refuses an upgrade that resolves to nothing", async () => {
    resolved = null
    const ws = new WebSocket(`ws://127.0.0.1:${BROWSER_PORT()}/hmr`)
    const status = await new Promise<number>((resolve) => ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)))
    expect(status).toBe(404)
  })
})

/** A proxy of its own on an ephemeral port; `sockets` records every tunnel it opened. */
async function serve(options: Partial<Parameters<typeof createPreviewProxy>[0]> = {}) {
  const sockets: FakeTunnelWs[] = []
  const tracking: OpenChannelSocket = () => {
    const ws = new FakeTunnelWs(app)
    sockets.push(ws)
    setTimeout(() => ws.ready(), 60)
    return ws as unknown as WebSocket
  }
  const p = createPreviewProxy({ resolve: async () => resolved, frameAncestors: ["https://compass.example"], openSocket: tracking, ...options })
  const server = http.createServer((req, res) => void p.handleRequest(req, res))
  server.on("upgrade", (req, socket, head) => void p.handleUpgrade(req, socket, head))
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
  return {
    sockets,
    port: (server.address() as net.AddressInfo).port,
    stop: async () => {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    },
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("lifecycle: a browser that leaves leaves nothing behind", () => {
  it("destroys the tunnel when the browser disconnects while the tunnel is still opening", async () => {
    const p = await serve()
    try {
      const req = http.get({ host: "127.0.0.1", port: p.port, path: "/hang", agent: false })
      req.on("error", () => {})
      await sleep(20) // the tunnel is opening (ready comes after 60 ms)
      req.destroy()
      await sleep(250)
      expect(p.sockets).toHaveLength(1)
      expect(p.sockets[0]!.readyState).toBe(WebSocket.CLOSED)
    } finally {
      await p.stop()
    }
  })

  it("destroys the tunnel when the browser disconnects mid-request on an open tunnel", async () => {
    const p = await serve()
    try {
      const req = http.get({ host: "127.0.0.1", port: p.port, path: "/hang", agent: false })
      req.on("error", () => {})
      await sleep(150)
      expect(p.sockets[0]!.readyState).toBe(WebSocket.OPEN)
      req.destroy()
      await sleep(150)
      expect(p.sockets[0]!.readyState).toBe(WebSocket.CLOSED)
    } finally {
      await p.stop()
    }
  })

  it("survives a browser socket reset while an upgrade is still being resolved, and opens no tunnel for it", async () => {
    const p = await serve({ resolve: async () => { await sleep(80); return resolved } })
    try {
      const client = net.connect(p.port, "127.0.0.1")
      client.on("error", () => {})
      await new Promise<void>((r) => client.once("connect", () => r()))
      client.write(`GET /hmr HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from("0123456789abcdef").toString("base64")}\r\n\r\n`)
      await sleep(20)
      client.resetAndDestroy() // ECONNRESET on the proxy's side while resolve() is pending: an uncaught exception without a listener
      await sleep(300)
      expect(p.sockets).toHaveLength(0)
    } finally {
      await p.stop()
    }
  })

  it("does not cut off a request that is still being sent because of the response-headers timeout", async () => {
    const p = await serve({ headersTimeoutMs: 80 })
    try {
      const body = new Promise<string>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: p.port, path: "/upload", method: "POST", agent: false }, (res) => {
          let out = ""
          res.on("data", (c) => (out += c))
          res.on("end", () => resolve(out))
        })
        req.on("error", reject)
        req.write("a")
        setTimeout(() => req.end("b"), 250) // slower than headersTimeoutMs, but the app has not been asked to answer yet
      })
      expect(JSON.parse(await body).body).toBe("ab")
    } finally {
      await p.stop()
    }
  })
})

describe("framing policy when the host configures no frame-ancestors", () => {
  it("keeps the app's own X-Frame-Options instead of silently removing the only framing protection", async () => {
    const p = await serve({ frameAncestors: [] })
    try {
      await sleep(0)
      const res = await fetch(`http://127.0.0.1:${p.port}/x`)
      expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN")
      expect(res.headers.get("content-security-policy")).toBeNull()
    } finally {
      await p.stop()
    }
  })
})

describe("openTunnel target validation", () => {
  const good = { url: RUN_URL, headers: { "x-sandbox-secret": SECRET } }
  it.each([0, -1, 65536, 3000.5, Number.NaN])("refuses port %s without opening a socket", async (port) => {
    await expect(openTunnel({ endpoint: good, port }, { openSocket })).rejects.toMatchObject({ code: TUNNEL_CLOSE.BAD_PORT })
    expect(opened).toHaveLength(0)
  })
  it.each(["wss://sandbox.example/other", "wss://sandbox.example/run/", "file:///run", "ftp://sandbox.example/run", "wss://u:p@sandbox.example/run", "not a url"])(
    "refuses the endpoint %s without sending its credential anywhere",
    async (endpointUrl) => {
      await expect(openTunnel({ endpoint: { url: endpointUrl, headers: good.headers }, port: APP_PORT }, { openSocket })).rejects.toBeInstanceOf(TunnelOpenError)
      expect(opened).toHaveLength(0)
    }
  )
})

describe("openTunnel", () => {
  const target = () => ({ endpoint: { url: RUN_URL, headers: { "x-sandbox-secret": SECRET } }, port: APP_PORT })

  it("rejects with the sandbox's close code when nothing listens", async () => {
    listening.clear()
    await expect(openTunnel(target(), { openSocket })).rejects.toMatchObject({ code: TUNNEL_CLOSE.NO_LISTENER })
  })

  it("times out on an endpoint that never says ready", async () => {
    silent = true
    await expect(openTunnel(target(), { openSocket, timeoutMs: 50 })).rejects.toMatchObject({ code: "timeout" })
    await expect(openTunnel(target(), { openSocket, timeoutMs: 50 })).rejects.toBeInstanceOf(TunnelOpenError)
  })

  it("rejects with the transport error when the connection itself fails", async () => {
    await expect(openTunnel({ ...target(), endpoint: { url: RUN_URL, headers: {} } }, { openSocket })).rejects.toMatchObject({ code: "error" })
  })
})

describe("framingPolicy", () => {
  const ours = ["https://compass.example"]
  it("is just ours when the app sent no policy", () => {
    expect(framingPolicy(undefined, ours)).toBe("frame-ancestors https://compass.example")
    expect(framingPolicy("", ours)).toBe("frame-ancestors https://compass.example")
  })
  it("replaces the app's frame-ancestors and keeps every other directive, in order", () => {
    expect(framingPolicy("default-src 'self'; frame-ancestors 'self'; img-src data:", ours)).toBe("default-src 'self'; img-src data:; frame-ancestors https://compass.example")
    expect(framingPolicy("FRAME-ANCESTORS 'none'", ours)).toBe("frame-ancestors https://compass.example")
    // a directive that merely starts with the same letters is not removed
    expect(framingPolicy("frame-src 'self'", ours)).toBe("frame-src 'self'; frame-ancestors https://compass.example")
  })
  it("handles several policies (a comma-joined value or a list): none of their frame-ancestors survives, the rest does", () => {
    const joined = framingPolicy("img-src 'self'; frame-ancestors 'self', frame-ancestors 'none'; connect-src 'self'", ours)
    const listed = framingPolicy(["img-src 'self'; frame-ancestors 'self'", "frame-ancestors 'none'; connect-src 'self'"], ours)
    expect(joined).toBe(listed)
    expect(joined).toBe("img-src 'self', connect-src 'self'; frame-ancestors https://compass.example")
  })
  it("allows several Compass origins", () => {
    expect(framingPolicy("frame-ancestors 'self'", ["https://a.example", "https://b.example"])).toBe("frame-ancestors https://a.example https://b.example")
  })
})
