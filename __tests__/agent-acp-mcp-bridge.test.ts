import http from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  AcpMcpDispatcher,
  CALL_MCP_TOOL_DEFINITION,
  MAX_BRIDGE_BODY_BYTES,
  MAX_DISPATCH_ARGS_BYTES,
  parseCallMcpToolInput,
  startAcpMcpBridge,
  type StartedAcpMcpBridge,
  type UpstreamMcpCaller,
} from "../scripts/agent/acp-mcp-bridge"
import { CALL_MCP_TOOL_NAME, COMPASS_BRIDGE_MCP_KEY, type AcpMcpServerHttp } from "../scripts/agent/acp-adapter"

const activeClosers: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop()
    if (close) await close()
  }
})

async function startMockUpstreamMcp(opts: {
  sse?: boolean
  expectedBearer?: string
  expectedBypass?: string
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  onCall?: (name: string, args: Record<string, unknown>) => { content: Array<{ type: "text"; text: string }>; isError?: boolean }
}): Promise<{ url: string; receivedAuthHeaders: string[]; receivedBypassHeaders: string[] }> {
  const receivedAuthHeaders: string[] = []
  const receivedBypassHeaders: string[] = []
  const tools = opts.tools ?? [
    {
      name: "create_task",
      description: "Create a Compass task",
      inputSchema: { type: "object", properties: { workspaceId: { type: "string" }, title: { type: "string" } }, required: ["workspaceId", "title"] },
    },
    {
      name: "create_feedback",
      description: "Create a Compass feedback bug",
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    },
  ]

  const server = http.createServer((req, res) => {
    if (typeof req.headers.authorization === "string") receivedAuthHeaders.push(req.headers.authorization)
    if (typeof req.headers["x-vercel-protection-bypass"] === "string") {
      receivedBypassHeaders.push(req.headers["x-vercel-protection-bypass"])
    }
    if (opts.expectedBearer && req.headers.authorization !== `Bearer ${opts.expectedBearer}`) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }))
      return
    }
    if (opts.expectedBypass && req.headers["x-vercel-protection-bypass"] !== opts.expectedBypass) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "missing bypass" }))
      return
    }

    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string; params?: Record<string, unknown> }
      if (msg.id === undefined) {
        res.writeHead(202).end()
        return
      }
      let result: unknown = {}
      let error: { code: number; message: string } | undefined
      if (msg.method === "initialize") {
        result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-compass", version: "1.0" } }
      } else if (msg.method === "tools/list") {
        result = { tools }
      } else if (msg.method === "tools/call") {
        const name = String(msg.params?.name ?? "")
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>
        if (!tools.some((t) => t.name === name)) {
          error = { code: -32602, message: `Unknown tool: ${name}` }
        } else if (opts.onCall) {
          result = opts.onCall(name, args)
        } else {
          result = { content: [{ type: "text", text: JSON.stringify({ ok: true, called: name, args }) }], isError: false }
        }
      }
      const envelope = error ? { jsonrpc: "2.0", id: msg.id, error } : { jsonrpc: "2.0", id: msg.id, result }
      if (opts.sse) {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-mock-1" })
        res.end(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`)
      } else {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-mock-1" })
        res.end(JSON.stringify(envelope))
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const addr = server.address() as { port: number }
  activeClosers.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { url: `http://127.0.0.1:${addr.port}/api/mcp`, receivedAuthHeaders, receivedBypassHeaders }
}

async function postBridgeRpc(bridge: StartedAcpMcpBridge, body: unknown, authOverride?: string | null) {
  const defaultAuth = bridge.serverConfig.headers.find((h) => h.name === "Authorization")?.value
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (authOverride !== null) {
    headers.authorization = authOverride ?? defaultAuth ?? ""
  }
  const res = await fetch(bridge.url, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

describe("parseCallMcpToolInput", () => {
  it("validates required server, tool name regex, argsJson size/object, and rejects extra keys", () => {
    expect(parseCallMcpToolInput({})).toEqual({ ok: false, error: 'Missing required "server" argument.' })
    expect(parseCallMcpToolInput({ server: "compass", extra: 1 })).toEqual({ ok: false, error: 'Unknown argument "extra".' })
    expect(parseCallMcpToolInput({ server: "compass", tool: "bad tool name!" })).toEqual({
      ok: false,
      error: 'Invalid tool name "bad tool name!".',
    })
    expect(parseCallMcpToolInput({ server: "compass", tool: "create_task", argsJson: "[1,2,3]" })).toEqual({
      ok: false,
      error: "argsJson must decode to a JSON object.",
    })
    expect(parseCallMcpToolInput({ server: "compass", tool: "create_task", argsJson: "{bad" })).toEqual({
      ok: false,
      error: "argsJson must be a valid JSON object string.",
    })
    const oversized = JSON.stringify({ pad: "a".repeat(MAX_DISPATCH_ARGS_BYTES + 10) })
    expect(parseCallMcpToolInput({ server: "compass", tool: "create_task", argsJson: oversized })).toEqual({
      ok: false,
      error: `argsJson exceeds maximum size of ${MAX_DISPATCH_ARGS_BYTES} bytes.`,
    })
    expect(parseCallMcpToolInput({ server: "compass", tool: "create_task", argsJson: '{"title":"Bug"}', schemaOnly: false })).toEqual({
      ok: true,
      server: "compass",
      tool: "create_task",
      args: { title: "Bug" },
      schemaOnly: false,
    })
  })
})

describe("AcpMcpDispatcher security and policy enforcement", () => {
  function makeStubUpstream(): { caller: UpstreamMcpCaller; callTool: ReturnType<typeof vi.fn>; listTools: ReturnType<typeof vi.fn> } {
    const listTools = vi.fn(async () => [
      { name: "create_task", description: "Create a task", inputSchema: { type: "object", properties: { title: { type: "string" } } } },
    ])
    const callTool = vi.fn(async (server: string, tool: string, args: Record<string, unknown>) => ({
      text: JSON.stringify({ server, tool, args }),
      isError: false,
    }))
    return { caller: { listTools, callTool, close: vi.fn() }, callTool, listTools }
  }

  it("blocks recursive call_mcp_tool and bridge self-targeting", async () => {
    const { caller, callTool } = makeStubUpstream()
    const dispatcher = new AcpMcpDispatcher(caller, {
      sandboxClass: "STANDARD",
      allowedUpstreamServers: ["compass", COMPASS_BRIDGE_MCP_KEY],
    })

    const r1 = await dispatcher.dispatch({ server: COMPASS_BRIDGE_MCP_KEY, tool: CALL_MCP_TOOL_NAME })
    expect(r1.isError).toBe(true)
    expect(r1.content[0]!.text).toContain("recursively")

    const r2 = await dispatcher.dispatch({ server: "compass", tool: CALL_MCP_TOOL_NAME })
    expect(r2.isError).toBe(true)
    expect(r2.content[0]!.text).toContain("recursively")

    const r3 = await dispatcher.dispatch({ server: COMPASS_BRIDGE_MCP_KEY })
    expect(r3.isError).toBe(true)
    expect(r3.content[0]!.text).toContain("recursively")

    expect(callTool).not.toHaveBeenCalled()
  })

  it("rejects unknown or disallowed servers and cannot bypass evaluateAcpPermission", async () => {
    const { caller, callTool, listTools } = makeStubUpstream()
    const dispatcher = new AcpMcpDispatcher(caller, {
      sandboxClass: "STANDARD",
      allowedUpstreamServers: ["compass"],
    })

    const disallowed = await dispatcher.dispatch({ server: "evil_server", tool: "run_shell" })
    expect(disallowed.isError).toBe(true)
    expect(disallowed.content[0]!.text).toContain("Unknown or disallowed MCP server")
    expect(callTool).not.toHaveBeenCalled()
    expect(listTools).not.toHaveBeenCalled()
  })

  it("enforces per-turn call cap on tool invocations", async () => {
    const { caller, callTool } = makeStubUpstream()
    const dispatcher = new AcpMcpDispatcher(caller, {
      sandboxClass: "STANDARD",
      allowedUpstreamServers: ["compass"],
      maxCalls: 2,
    })

    const c1 = await dispatcher.dispatch({ server: "compass", tool: "create_task", argsJson: '{"title":"1"}' })
    const c2 = await dispatcher.dispatch({ server: "compass", tool: "create_task", argsJson: '{"title":"2"}' })
    const c3 = await dispatcher.dispatch({ server: "compass", tool: "create_task", argsJson: '{"title":"3"}' })
    expect(c1.isError).toBe(false)
    expect(c2.isError).toBe(false)
    expect(c3.isError).toBe(true)
    expect(c3.content[0]!.text).toContain("Per-turn MCP dispatch limit (2) exceeded")
    expect(callTool).toHaveBeenCalledTimes(2)
  })

  it("returns unknown tool errors cleanly in schemaOnly mode without invoking upstream", async () => {
    const { caller, callTool } = makeStubUpstream()
    const dispatcher = new AcpMcpDispatcher(caller, {
      sandboxClass: "STANDARD",
      allowedUpstreamServers: ["compass"],
    })

    const missing = await dispatcher.dispatch({ server: "compass", tool: "nonexistent_tool", schemaOnly: true })
    expect(missing.isError).toBe(true)
    expect(missing.content[0]!.text).toContain('Unknown tool "nonexistent_tool"')
    expect(callTool).not.toHaveBeenCalled()
  })
})

describe("startAcpMcpBridge loopback HTTP MCP server", () => {
  it("authenticates loopback requests, proxies SSE Streamable HTTP upstream with the same Bearer token, and supports list/schemaOnly/call", async () => {
    const upstream = await startMockUpstreamMcp({
      sse: true,
      expectedBearer: "cmp_turn_secret_123",
      expectedBypass: "byp_secret",
    })
    const upstreamConfigs: AcpMcpServerHttp[] = [
      {
        type: "http",
        name: "compass",
        url: upstream.url,
        headers: [
          { name: "Authorization", value: "Bearer cmp_turn_secret_123" },
          { name: "x-vercel-protection-bypass", value: "byp_secret" },
        ],
      },
    ]

    const bridge = await startAcpMcpBridge({
      upstreamServers: upstreamConfigs,
      sandboxClass: "STANDARD",
      allowedUpstreamServers: ["compass"],
    })
    activeClosers.push(bridge.close)

    // Rejects missing / wrong bearer token on loopback.
    const unauth = await postBridgeRpc(bridge, { jsonrpc: "2.0", id: 1, method: "tools/list" }, null)
    expect(unauth.status).toBe(401)
    const wrongAuth = await postBridgeRpc(bridge, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "Bearer wrong")
    expect(wrongAuth.status).toBe(401)

    // Rejects oversized request body.
    const bigBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(MAX_BRIDGE_BODY_BYTES + 100) })
    const tooLarge = await postBridgeRpc(bridge, bigBody)
    expect(tooLarge.status).toBe(413)

    // tools/list returns ONLY call_mcp_tool.
    const listRes = await postBridgeRpc(bridge, { jsonrpc: "2.0", id: 1, method: "tools/list" })
    expect(listRes.status).toBe(200)
    expect(listRes.json.result.tools).toEqual([CALL_MCP_TOOL_DEFINITION])

    // List upstream compass tools.
    const compassList = await postBridgeRpc(bridge, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: CALL_MCP_TOOL_NAME, arguments: { server: "compass" } },
    })
    expect(compassList.json.result.isError).toBe(false)
    const listedPayload = JSON.parse(compassList.json.result.content[0].text)
    expect(listedPayload.server).toBe("compass")
    expect(listedPayload.tools.map((t: { name: string }) => t.name)).toEqual(["create_task", "create_feedback"])

    // Inspect schemaOnly without calling upstream tools/call.
    const schemaRes = await postBridgeRpc(bridge, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: CALL_MCP_TOOL_NAME, arguments: { server: "compass", tool: "create_task", schemaOnly: true } },
    })
    expect(schemaRes.json.result.isError).toBe(false)
    const schemaPayload = JSON.parse(schemaRes.json.result.content[0].text)
    expect(schemaPayload.tool).toBe("create_task")
    expect(schemaPayload.inputSchema.required).toEqual(["workspaceId", "title"])

    // Invoke create_task via bridge and verify exact bearer + bypass headers reached upstream.
    const callRes = await postBridgeRpc(bridge, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: CALL_MCP_TOOL_NAME,
        arguments: {
          server: "compass",
          tool: "create_task",
          argsJson: JSON.stringify({ workspaceId: "ws-1", title: "Fix link pill" }),
        },
      },
    })
    expect(callRes.json.result.isError).toBe(false)
    expect(JSON.parse(callRes.json.result.content[0].text)).toEqual({
      ok: true,
      called: "create_task",
      args: { workspaceId: "ws-1", title: "Fix link pill" },
    })
    expect(upstream.receivedAuthHeaders.every((h) => h === "Bearer cmp_turn_secret_123")).toBe(true)
    expect(upstream.receivedBypassHeaders.every((h) => h === "byp_secret")).toBe(true)

    // Unknown upstream tool surfaces clean error.
    const unknownTool = await postBridgeRpc(bridge, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: CALL_MCP_TOOL_NAME,
        arguments: { server: "compass", tool: "does_not_exist", argsJson: "{}" },
      },
    })
    expect(unknownTool.json.result.isError).toBe(true)
    expect(unknownTool.json.result.content[0].text).toContain("Unknown tool: does_not_exist")
  })
})
