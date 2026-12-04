// Local loopback MCP dispatcher bridge for Antigravity (`agy acp`) turns (strip-only TypeScript).
//
// `agy acp` enforces a ~128-declaration eager tool cap across built-ins + MCP servers and
// omits its built-in `call_mcp_tool` dispatcher, leaving larger-schema Compass MCP tools
// (create_task, list_tasks, create_feedback, etc.) uncallable.
//
// This module runs an in-process, loopback-only (127.0.0.1), bearer-authenticated HTTP MCP
// server exposing a single tiny-schema tool (`call_mcp_tool`) that lists, inspects schemas
// for, and invokes tools on the turn's already-authorized upstream MCP servers using the
// exact same MCP_TOKEN, server-side applyToolGate, and evaluateAcpPermission boundary.

import { randomBytes, timingSafeEqual } from "node:crypto"
import http from "node:http"
import https from "node:https"
import {
  CALL_MCP_TOOL_NAME,
  COMPASS_BRIDGE_MCP_KEY,
  evaluateAcpPermission,
  normalizeAcpToolName,
  type AcpMcpServerHttp,
} from "./acp-adapter.ts"

export const BRIDGE_MCP_PROTOCOL_VERSION = "2025-06-18"
export const BRIDGE_SERVER_INFO = { name: "compass-antigravity-bridge", version: "1.0.0" }
export const MAX_BRIDGE_BODY_BYTES = 512 * 1024
export const MAX_DISPATCH_ARGS_BYTES = 256 * 1024
export const MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000
export const MAX_TOOL_LIST_PAGES = 10
export const DEFAULT_MAX_DISPATCH_CALLS = 100

const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const ALLOWED_INPUT_KEYS = new Set(["server", "tool", "argsJson", "schemaOnly"])

export const CALL_MCP_TOOL_DEFINITION = {
  name: CALL_MCP_TOOL_NAME,
  description:
    "List (omit tool), inspect inputSchema (schemaOnly: true), or invoke any MCP tool omitted from Eager.",
  inputSchema: {
    type: "object",
    properties: {
      server: { type: "string", description: "MCP server name (e.g. compass, web_search, or connector slug)" },
      tool: { type: "string", description: "Tool name to invoke or inspect; omit to list tools on server" },
      argsJson: { type: "string", description: "JSON object string of arguments for the target tool" },
      schemaOnly: { type: "boolean", description: "When true with tool set, return inputSchema without invoking" },
    },
    required: ["server"],
    additionalProperties: false,
  },
} as const

export type UpstreamToolDescriptor = {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export type ParsedDispatchInput =
  | { ok: true; server: string; tool: string; args: Record<string, unknown>; schemaOnly: boolean }
  | { ok: false; error: string }

export type UpstreamMcpCaller = {
  listTools(serverName: string): Promise<UpstreamToolDescriptor[]>
  callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>
  close(): void
}

export type BridgeDispatchPolicy = {
  sandboxClass: "STANDARD" | "DEVELOPER"
  allowedUpstreamServers: readonly string[]
  maxCalls?: number
}

export type BridgeCallResult = {
  content: Array<{ type: "text"; text: string }>
  isError: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function textPayload(text: string, isError: boolean): BridgeCallResult {
  return { content: [{ type: "text", text }], isError }
}

export function parseCallMcpToolInput(rawArgs: unknown): ParsedDispatchInput {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "Arguments must be a JSON object." }
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      return { ok: false, error: `Unknown argument "${key}".` }
    }
  }
  const server = typeof rawArgs.server === "string" ? rawArgs.server.trim() : ""
  if (!server) {
    return { ok: false, error: 'Missing required "server" argument.' }
  }
  if (rawArgs.tool !== undefined && typeof rawArgs.tool !== "string") {
    return { ok: false, error: '"tool" must be a string when provided.' }
  }
  const tool = typeof rawArgs.tool === "string" ? rawArgs.tool.trim() : ""
  if (tool && !TOOL_NAME_RE.test(tool)) {
    return { ok: false, error: `Invalid tool name "${tool}".` }
  }
  if (rawArgs.schemaOnly !== undefined && typeof rawArgs.schemaOnly !== "boolean") {
    return { ok: false, error: '"schemaOnly" must be a boolean when provided.' }
  }
  const schemaOnly = rawArgs.schemaOnly === true

  let parsedArgs: Record<string, unknown> = {}
  if (rawArgs.argsJson !== undefined) {
    if (typeof rawArgs.argsJson !== "string") {
      return { ok: false, error: "argsJson must be a JSON object string." }
    }
    if (Buffer.byteLength(rawArgs.argsJson, "utf8") > MAX_DISPATCH_ARGS_BYTES) {
      return { ok: false, error: `argsJson exceeds maximum size of ${MAX_DISPATCH_ARGS_BYTES} bytes.` }
    }
    const trimmed = rawArgs.argsJson.trim()
    if (trimmed.length > 0) {
      let decoded: unknown
      try {
        decoded = JSON.parse(trimmed)
      } catch {
        return { ok: false, error: "argsJson must be a valid JSON object string." }
      }
      if (!isPlainObject(decoded)) {
        return { ok: false, error: "argsJson must decode to a JSON object." }
      }
      parsedArgs = decoded
    }
  }

  return { ok: true, server, tool, args: parsedArgs, schemaOnly }
}

function formatImagePlaceholder(item: Record<string, unknown>): string {
  const source = isPlainObject(item.source) ? item.source : undefined
  const mediaType =
    (typeof item.mimeType === "string" && item.mimeType) ||
    (typeof source?.media_type === "string" && source.media_type) ||
    "image"
  const data =
    (typeof item.data === "string" && item.data) ||
    (typeof source?.data === "string" && source.data) ||
    ""
  if (!data) return `[image: ${mediaType}]`
  const kb = Math.max(1, Math.round((data.length * 3) / 4 / 1024))
  return `[image: ${mediaType}, ${kb}kB]`
}

export function formatUpstreamToolResult(res: unknown): { text: string; isError: boolean } {
  const obj = isPlainObject(res) ? res : {}
  const isError = Boolean(obj.isError)
  const blocks = Array.isArray(obj.content) ? obj.content : []
  const parts: string[] = []
  for (const raw of blocks) {
    if (!isPlainObject(raw)) {
      parts.push(String(raw ?? ""))
    } else if (raw.type === "text") {
      parts.push(typeof raw.text === "string" ? raw.text : "")
    } else if (raw.type === "image") {
      parts.push(formatImagePlaceholder(raw))
    } else {
      parts.push(JSON.stringify(raw))
    }
  }
  let text = parts.join("\n").trim()
  if (isPlainObject(obj.structuredContent)) {
    const serialized = JSON.stringify(obj.structuredContent)
    if (!text) {
      text = serialized
    } else if (!text.includes(serialized)) {
      text = `${text}\n\nstructuredContent:\n${serialized}`
    }
  }
  if (!text) {
    text = isError ? "Tool call failed." : "Tool call completed."
  }
  return { text, isError }
}

function parseSseJsonRpcResponse(body: string, requestId: number): unknown {
  const lines = body.split(/\r?\n/)
  let dataLines: string[] = []
  let lastValid: unknown = undefined

  const flush = (): unknown => {
    if (dataLines.length === 0) return undefined
    const payload = dataLines.join("\n").trim()
    dataLines = []
    if (!payload) return undefined
    try {
      const parsed = JSON.parse(payload) as { id?: unknown }
      if (parsed && typeof parsed === "object") {
        lastValid = parsed
        if (parsed.id === requestId) return parsed
      }
    } catch {
      // ignore non-JSON SSE comments/events
    }
    return undefined
  }

  for (const line of lines) {
    if (line === "") {
      const matched = flush()
      if (matched !== undefined) return matched
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart())
    }
  }
  const matched = flush()
  return matched !== undefined ? matched : lastValid
}

// ── Upstream Streamable HTTP MCP client ─────────────────────────────────────

class UpstreamHttpConnection {
  private readonly serverConfig: AcpMcpServerHttp
  private readonly timeoutMs: number
  private nextId = 1
  private sessionId: string | undefined
  private negotiatedProtocolVersion: string | undefined
  private readyPromise: Promise<void> | null = null
  private cachedTools: UpstreamToolDescriptor[] | null = null
  private closed = false
  private readonly activeRequests = new Set<http.ClientRequest>()

  constructor(serverConfig: AcpMcpServerHttp, timeoutMs: number) {
    this.serverConfig = serverConfig
    this.timeoutMs = timeoutMs
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const entry of this.serverConfig.headers) {
      headers[entry.name] = entry.value
    }
    const lowerMap = new Map(Object.keys(headers).map((k) => [k.toLowerCase(), k]))
    const setHeader = (name: string, value: string) => {
      const existing = lowerMap.get(name.toLowerCase())
      if (existing) delete headers[existing]
      headers[name] = value
      lowerMap.set(name.toLowerCase(), name)
    }
    setHeader("content-type", "application/json")
    setHeader("accept", "application/json, text/event-stream")
    if (this.sessionId) setHeader("mcp-session-id", this.sessionId)
    if (this.negotiatedProtocolVersion) setHeader("mcp-protocol-version", this.negotiatedProtocolVersion)
    return headers
  }

  private ensureInitialized(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        const initRes = (await this.sendRpc(
          "initialize",
          {
            protocolVersion: BRIDGE_MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: BRIDGE_SERVER_INFO,
          },
          true,
        )) as { protocolVersion?: unknown } | undefined
        this.negotiatedProtocolVersion =
          typeof initRes?.protocolVersion === "string" && initRes.protocolVersion
            ? initRes.protocolVersion
            : BRIDGE_MCP_PROTOCOL_VERSION
        await this.sendRpc("notifications/initialized", undefined, false)
      })().catch((error) => {
        this.readyPromise = null
        this.negotiatedProtocolVersion = undefined
        this.sessionId = undefined
        throw error
      })
    }
    return this.readyPromise
  }

  private sendRpc(method: string, params: unknown, expectReply: boolean): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`MCP server "${this.serverConfig.name}" connection is closed.`))
    }
    const parsedUrl = new URL(this.serverConfig.url)
    const requestFn = parsedUrl.protocol === "https:" ? https.request : http.request
    const requestId = expectReply ? this.nextId++ : undefined
    const body = JSON.stringify({
      jsonrpc: "2.0",
      ...(requestId !== undefined ? { id: requestId } : {}),
      method,
      ...(params !== undefined ? { params } : {}),
    })

    return new Promise((resolve, reject) => {
      let settled = false
      const finishResolve = (value: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.activeRequests.delete(req)
        resolve(value)
      }
      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.activeRequests.delete(req)
        reject(err)
      }

      const req = requestFn(
        parsedUrl,
        {
          method: "POST",
          headers: {
            ...this.buildHeaders(),
            "content-length": String(Buffer.byteLength(body, "utf8")),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0
          const returnedSessionId = res.headers["mcp-session-id"]
          if (typeof returnedSessionId === "string" && returnedSessionId.trim()) {
            this.sessionId = returnedSessionId.trim()
          }

          const chunks: Buffer[] = []
          let totalBytes = 0
          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.byteLength
            if (totalBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
              res.destroy()
              finishReject(new Error(`Upstream MCP response from "${this.serverConfig.name}" exceeded size cap.`))
              return
            }
            chunks.push(chunk)
          })
          res.on("end", () => {
            if (settled) return
            const text = Buffer.concat(chunks).toString("utf8")
            if (!expectReply && status >= 200 && status < 300) {
              finishResolve(undefined)
              return
            }
            if (status < 200 || status >= 300) {
              finishReject(
                new Error(`Upstream MCP "${this.serverConfig.name}" returned HTTP ${status}: ${text.slice(0, 300)}`),
              )
              return
            }
            if (!text.trim()) {
              finishResolve(undefined)
              return
            }
            const contentType = String(res.headers["content-type"] ?? "").toLowerCase()
            let envelope: unknown
            if (contentType.includes("text/event-stream")) {
              envelope = parseSseJsonRpcResponse(text, requestId ?? 0)
            } else {
              try {
                envelope = JSON.parse(text)
              } catch {
                finishReject(new Error(`Upstream MCP "${this.serverConfig.name}" returned invalid JSON.`))
                return
              }
            }
            if (!isPlainObject(envelope)) {
              finishReject(new Error(`Upstream MCP "${this.serverConfig.name}" returned empty response.`))
              return
            }
            if (isPlainObject(envelope.error)) {
              const msg =
                typeof envelope.error.message === "string" && envelope.error.message
                  ? envelope.error.message
                  : JSON.stringify(envelope.error)
              finishReject(new Error(msg))
              return
            }
            finishResolve(envelope.result)
          })
          res.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))))
        },
      )

      const timer = setTimeout(() => {
        req.destroy()
        finishReject(new Error(`Upstream MCP "${this.serverConfig.name}" timed out after ${this.timeoutMs}ms.`))
      }, this.timeoutMs)
      timer.unref?.()

      req.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))))
      this.activeRequests.add(req)
      req.end(body)
    })
  }

  async listTools(): Promise<UpstreamToolDescriptor[]> {
    if (this.cachedTools) return this.cachedTools
    await this.ensureInitialized()
    const collected: UpstreamToolDescriptor[] = []
    let cursor: string | undefined = undefined
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const res = (await this.sendRpc("tools/list", cursor ? { cursor } : {}, true)) as
        | { tools?: unknown; nextCursor?: unknown }
        | undefined
      const tools = Array.isArray(res?.tools) ? res.tools : []
      for (const entry of tools) {
        if (!isPlainObject(entry) || typeof entry.name !== "string" || !entry.name.trim()) continue
        collected.push({
          name: entry.name.trim(),
          ...(typeof entry.description === "string" ? { description: entry.description } : {}),
          ...(isPlainObject(entry.inputSchema) ? { inputSchema: entry.inputSchema } : {}),
        })
      }
      if (typeof res?.nextCursor === "string" && res.nextCursor.trim()) {
        cursor = res.nextCursor.trim()
      } else {
        break
      }
    }
    this.cachedTools = collected
    return collected
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    await this.ensureInitialized()
    const res = await this.sendRpc("tools/call", { name: toolName, arguments: args }, true)
    return formatUpstreamToolResult(res)
  }

  close(): void {
    this.closed = true
    for (const req of [...this.activeRequests]) {
      req.destroy()
    }
    this.activeRequests.clear()
  }
}

export class UpstreamHttpMcpPool implements UpstreamMcpCaller {
  private readonly configs = new Map<string, AcpMcpServerHttp>()
  private readonly connections = new Map<string, UpstreamHttpConnection>()
  private readonly timeoutMs: number

  constructor(servers: readonly AcpMcpServerHttp[], timeoutMs: number = DEFAULT_UPSTREAM_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs
    for (const server of servers) {
      if (server.name === COMPASS_BRIDGE_MCP_KEY) continue
      this.configs.set(server.name, server)
    }
  }

  private getConnection(serverName: string): UpstreamHttpConnection {
    const existing = this.connections.get(serverName)
    if (existing) return existing
    const config = this.configs.get(serverName)
    if (!config) {
      throw new Error(`Unknown MCP server "${serverName}".`)
    }
    const conn = new UpstreamHttpConnection(config, this.timeoutMs)
    this.connections.set(serverName, conn)
    return conn
  }

  listTools(serverName: string): Promise<UpstreamToolDescriptor[]> {
    return this.getConnection(serverName).listTools()
  }

  callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    return this.getConnection(serverName).callTool(toolName, args)
  }

  close(): void {
    for (const conn of this.connections.values()) {
      conn.close()
    }
    this.connections.clear()
  }
}

// ── Core dispatcher (pure policy + routing, testable without sockets) ───────

const SYNTHETIC_PERMISSION_OPTIONS = [
  { optionId: "allow", kind: "allow_once", name: "Allow" },
  { optionId: "deny", kind: "reject_once", name: "Deny" },
] as const

export class AcpMcpDispatcher {
  private readonly upstream: UpstreamMcpCaller
  private readonly sandboxClass: "STANDARD" | "DEVELOPER"
  private readonly allowedUpstreamServers: readonly string[]
  private readonly allowedSet: Set<string>
  private readonly maxCalls: number
  private callCount = 0

  constructor(upstream: UpstreamMcpCaller, policy: BridgeDispatchPolicy) {
    this.upstream = upstream
    this.sandboxClass = policy.sandboxClass
    this.allowedUpstreamServers = policy.allowedUpstreamServers.filter((s) => s !== COMPASS_BRIDGE_MCP_KEY)
    this.allowedSet = new Set(this.allowedUpstreamServers)
    this.maxCalls = policy.maxCalls ?? DEFAULT_MAX_DISPATCH_CALLS
  }

  async dispatch(rawArgs: unknown): Promise<BridgeCallResult> {
    const parsed = parseCallMcpToolInput(rawArgs)
    if (!parsed.ok) return textPayload(parsed.error, true)

    // Recursion guard: never allow invoking the bridge or call_mcp_tool through itself.
    if (
      parsed.server === COMPASS_BRIDGE_MCP_KEY ||
      parsed.tool === CALL_MCP_TOOL_NAME ||
      normalizeAcpToolName(parsed.tool, [COMPASS_BRIDGE_MCP_KEY]).startsWith(`mcp__${COMPASS_BRIDGE_MCP_KEY}__`)
    ) {
      return textPayload("Cannot invoke call_mcp_tool recursively.", true)
    }

    if (!this.allowedSet.has(parsed.server)) {
      return textPayload(
        `Unknown or disallowed MCP server "${parsed.server}". Available servers: ${this.allowedUpstreamServers.join(", ")}`,
        true,
      )
    }

    // Mode 1: list tools on the target server (omit tool).
    if (!parsed.tool) {
      try {
        const tools = await this.upstream.listTools(parsed.server)
        return textPayload(
          JSON.stringify({
            server: parsed.server,
            tools: tools.map((t) => ({ name: t.name, description: t.description ?? "" })),
          }),
          false,
        )
      } catch (error) {
        return textPayload(error instanceof Error ? error.message : String(error), true)
      }
    }

    // Mode 2: inspect one tool's JSON inputSchema without invoking it.
    if (parsed.schemaOnly) {
      try {
        const tools = await this.upstream.listTools(parsed.server)
        const match = tools.find((t) => t.name === parsed.tool)
        if (!match) {
          return textPayload(`Unknown tool "${parsed.tool}" on MCP server "${parsed.server}".`, true)
        }
        return textPayload(
          JSON.stringify({
            server: parsed.server,
            tool: match.name,
            description: match.description ?? "",
            inputSchema: match.inputSchema ?? { type: "object", properties: {} },
          }),
          false,
        )
      } catch (error) {
        return textPayload(error instanceof Error ? error.message : String(error), true)
      }
    }

    // Mode 3: invoke target tool — enforce per-turn cap and evaluateAcpPermission first.
    if (this.callCount >= this.maxCalls) {
      return textPayload(`Per-turn MCP dispatch limit (${this.maxCalls}) exceeded.`, true)
    }

    const canonicalName = `mcp__${parsed.server}__${parsed.tool}`
    const decision = evaluateAcpPermission(
      {
        toolCall: { name: canonicalName, kind: "other", rawInput: parsed.args },
        options: [...SYNTHETIC_PERMISSION_OPTIONS],
      },
      {
        sandboxClass: this.sandboxClass,
        allowedMcpServers: this.allowedUpstreamServers,
        allowBridgeTool: false,
      },
    )
    if (decision.outcome.outcome !== "selected" || decision.outcome.optionId !== "allow") {
      return textPayload(`Permission denied for ${parsed.server}/${parsed.tool}.`, true)
    }

    this.callCount += 1
    try {
      const res = await this.upstream.callTool(parsed.server, parsed.tool, parsed.args)
      return textPayload(res.text, res.isError)
    } catch (error) {
      return textPayload(error instanceof Error ? error.message : String(error), true)
    }
  }
}

// ── Loopback HTTP MCP server ────────────────────────────────────────────────

function verifyBearer(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue) return false
  const expected = `Bearer ${expectedToken}`
  const actualBuf = Buffer.from(headerValue, "utf8")
  const expectedBuf = Buffer.from(expected, "utf8")
  if (actualBuf.byteLength !== expectedBuf.byteLength) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

export type StartedAcpMcpBridge = {
  serverConfig: AcpMcpServerHttp
  url: string
  close: () => Promise<void>
}

export async function startAcpMcpBridge(opts: {
  upstreamServers: readonly AcpMcpServerHttp[]
  sandboxClass: "STANDARD" | "DEVELOPER"
  allowedUpstreamServers: readonly string[]
  maxCalls?: number
  timeoutMs?: number
  upstreamCaller?: UpstreamMcpCaller
}): Promise<StartedAcpMcpBridge> {
  const bridgeToken = randomBytes(24).toString("hex")
  const ownedPool = opts.upstreamCaller ? null : new UpstreamHttpMcpPool(opts.upstreamServers, opts.timeoutMs)
  const upstream = opts.upstreamCaller ?? ownedPool!
  const dispatcher = new AcpMcpDispatcher(upstream, {
    sandboxClass: opts.sandboxClass,
    allowedUpstreamServers: opts.allowedUpstreamServers,
    maxCalls: opts.maxCalls,
  })

  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0]
    if (pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not found" }))
      return
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" }).end(JSON.stringify({ error: "Method not allowed" }))
      return
    }
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined
    if (!verifyBearer(authHeader, bridgeToken)) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }))
      return
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    let aborted = false
    req.on("data", (chunk: Buffer) => {
      if (aborted) return
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_BRIDGE_BODY_BYTES) {
        aborted = true
        res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: "Payload too large" }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on("end", () => {
      if (aborted || res.writableEnded) return
      let message: unknown
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {
        res
          .writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
        return
      }
      if (!isPlainObject(message)) {
        res
          .writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }))
        return
      }

      const id = message.id
      const method = typeof message.method === "string" ? message.method : ""
      if (id === undefined || id === null) {
        res.writeHead(202).end()
        return
      }

      const replyJson = (payload: Record<string, unknown>) => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload))
        }
      }

      if (method === "initialize") {
        const params = isPlainObject(message.params) ? message.params : {}
        const proto =
          typeof params.protocolVersion === "string" && params.protocolVersion
            ? params.protocolVersion
            : BRIDGE_MCP_PROTOCOL_VERSION
        replyJson({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: proto,
            capabilities: { tools: {} },
            serverInfo: BRIDGE_SERVER_INFO,
          },
        })
        return
      }

      if (method === "ping") {
        replyJson({ jsonrpc: "2.0", id, result: {} })
        return
      }

      if (method === "tools/list") {
        replyJson({
          jsonrpc: "2.0",
          id,
          result: { tools: [CALL_MCP_TOOL_DEFINITION] },
        })
        return
      }

      if (method === "tools/call") {
        const params = isPlainObject(message.params) ? message.params : {}
        const toolName = typeof params.name === "string" ? params.name : ""
        if (toolName !== CALL_MCP_TOOL_NAME) {
          replyJson({
            jsonrpc: "2.0",
            id,
            result: textPayload(`Unknown bridge tool "${toolName}".`, true),
          })
          return
        }
        void dispatcher.dispatch(params.arguments ?? {}).then(
          (result) => replyJson({ jsonrpc: "2.0", id, result }),
          (err) =>
            replyJson({
              jsonrpc: "2.0",
              id,
              result: textPayload(err instanceof Error ? err.message : String(err), true),
            }),
        )
        return
      }

      replyJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })

  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  const url = `http://127.0.0.1:${port}/mcp`

  return {
    url,
    serverConfig: {
      type: "http",
      name: COMPASS_BRIDGE_MCP_KEY,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${bridgeToken}` }],
    },
    close: async () => {
      ownedPool?.close()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
