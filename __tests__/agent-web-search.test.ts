import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("ai", () => ({ gateway: { tools: { perplexitySearch: vi.fn() } }, generateText: vi.fn(), stepCountIs: vi.fn() }))

const { mockAgentCoreFetch } = vi.hoisted(() => ({ mockAgentCoreFetch: vi.fn() }))
vi.mock("@aws-sdk/credential-providers", () => ({
  fromNodeProviderChain: () => async () => ({
    accessKeyId: "test-access-key",
    secretAccessKey: "test-secret-key",
  }),
}))

import {
  MAX_SEARCHES_PER_TURN,
  MAX_SEARCH_ATTEMPTS_PER_TURN,
  MAX_SNIPPET_CHARS,
  bedrockSearchConfig,
  bedrockWebSearch,
  extractBedrockCitations,
  gatewayPerplexitySearch,
  isCompassWebSearchConfigured,
  selectSearchBackend,
  agentCoreSearchConfig,
  agentCoreWebSearch,
  shapeAgentCoreResults,
  claimSearchSlot,
  clampMaxResults,
  formatSearchOutcome,
  resetAgentWebSearchesAvailabilityCache,
  runWebSearch,
  shapeResults,
  type SearchBackend,
} from "@/lib/agent-web-search"

const scope = { credentialId: "11111111-1111-4111-8111-111111111111", userId: "u", workspaceId: "w", conversationId: null }

/** In-memory stand-in honouring the composite primary key. */
function fakePrisma(options: { missingTable?: boolean } = {}) {
  const rows = new Map<string, { seq: number; status: string; resultCount: number; resultUrls: string[]; query: string }>()
  const table = {
    findFirst: vi.fn(async (args: { where?: { credentialId: string } }) => {
      if (options.missingTable) throw Object.assign(new Error("missing"), { code: "P2021" })
      if (!args.where) return null
      const seqs = [...rows.values()].map(r => r.seq)
      return seqs.length ? { seq: Math.max(...seqs) } : null
    }),
    count: vi.fn(async () => [...rows.values()].filter(r => r.status !== "FAILED").length),
    create: vi.fn(async ({ data }: { data: { credentialId: string; seq: number; query: string } }) => {
      const key = `${data.credentialId}:${data.seq}`
      if (rows.has(key)) throw Object.assign(new Error("dup"), { code: "P2002" })
      rows.set(key, { seq: data.seq, status: "STARTED", resultCount: 0, resultUrls: [], query: data.query })
    }),
    update: vi.fn(async ({ where, data }: { where: { credentialId_seq: { credentialId: string; seq: number } }; data: Record<string, unknown> }) => {
      const row = rows.get(`${where.credentialId_seq.credentialId}:${where.credentialId_seq.seq}`)!
      Object.assign(row, data)
    }),
  }
  return { prisma: { agentWebSearch: table } as never, rows, table }
}

const ok = (n: number): SearchBackend => async () => ({
  ok: true,
  results: Array.from({ length: n }, (_, i) => ({ title: `t${i}`, url: `https://example.com/${i}`, snippet: "s" })),
})

beforeEach(() => resetAgentWebSearchesAvailabilityCache())

describe("shapeResults", () => {
  it("drops non-http(s) URLs and malformed items, truncates, and caps the count", () => {
    const long = "x".repeat(MAX_SNIPPET_CHARS + 500)
    const shaped = shapeResults(
      [
        { title: "a", url: "https://a.test/", snippet: long, date: "2026-01-01" },
        { title: "js", url: "javascript:alert(1)", snippet: "no" },
        { title: "file", url: "file:///etc/passwd", snippet: "no" },
        "junk",
        null,
        { url: "https://b.test/" },
        { title: "c", url: "http://c.test/" },
      ],
      2,
    )
    expect(shaped.map(r => r.url)).toEqual(["https://a.test/", "https://b.test/"])
    expect(shaped[0].snippet).toHaveLength(MAX_SNIPPET_CHARS)
    expect(shaped[1].title).toBe("https://b.test/")
  })

  it("returns [] for a non-array", () => {
    expect(shapeResults(undefined, 5)).toEqual([])
  })
})

describe("clampMaxResults", () => {
  it("defaults and clamps", () => {
    expect(clampMaxResults(undefined)).toBe(5)
    expect(clampMaxResults(0)).toBe(1)
    expect(clampMaxResults(99)).toBe(8)
    expect(clampMaxResults(3.9)).toBe(3)
  })
})

describe("claimSearchSlot", () => {
  it("hands out consecutive slots and then refuses", async () => {
    const { prisma } = fakePrisma()
    for (let i = 1; i <= MAX_SEARCHES_PER_TURN; i++) expect((await claimSearchSlot(prisma, scope, "q"))?.seq).toBe(i)
    expect(await claimSearchSlot(prisma, scope, "q")).toBeNull()
  })

  it("retries when it loses a race for the same slot", async () => {
    const { prisma, table } = fakePrisma()
    // Both callers read "no rows", both try seq 1: the second insert must retry at seq 2.
    const realFind = table.findFirst.getMockImplementation()!
    let stale = 2
    table.findFirst.mockImplementation(async (args: { where?: { credentialId: string } }) => (stale-- > 0 ? null : realFind(args)))
    const [a, b] = await Promise.all([claimSearchSlot(prisma, scope, "a"), claimSearchSlot(prisma, scope, "b")])
    expect([a?.seq, b?.seq].sort()).toEqual([1, 2])
  })

  it("rethrows errors that are not a unique violation", async () => {
    const { prisma, table } = fakePrisma()
    table.create.mockRejectedValueOnce(new Error("boom"))
    await expect(claimSearchSlot(prisma, scope, "q")).rejects.toThrow("boom")
  })
})

describe("runWebSearch", () => {
  it("audits a successful search with URLs only and reports what is left", async () => {
    const { prisma, rows } = fakePrisma()
    const outcome = await runWebSearch(prisma, scope, { query: "  hello  " }, ok(2))
    expect(outcome).toMatchObject({ status: "ok", remaining: MAX_SEARCHES_PER_TURN - 1 })
    const row = [...rows.values()][0]
    expect(row).toMatchObject({ status: "SUCCEEDED", resultCount: 2, query: "hello" })
    expect(row.resultUrls).toEqual(["https://example.com/0", "https://example.com/1"])
  })

  it("stops after the per-turn budget and never calls the backend again", async () => {
    const { prisma } = fakePrisma()
    const backend = vi.fn(ok(1))
    for (let i = 0; i < MAX_SEARCHES_PER_TURN; i++) await runWebSearch(prisma, scope, { query: "q" }, backend)
    expect(await runWebSearch(prisma, scope, { query: "q" }, backend)).toEqual({ status: "budget_exhausted" })
    expect(backend).toHaveBeenCalledTimes(MAX_SEARCHES_PER_TURN)
  })

  it("records FAILED but does not spend the budget when the backend fails", async () => {
    const { prisma, rows } = fakePrisma()
    const outcome = await runWebSearch(prisma, scope, { query: "q" }, async () => ({ ok: false, reason: "rate_limit" }))
    expect(outcome).toEqual({ status: "failed", reason: "rate_limit" })
    expect([...rows.values()][0].status).toBe("FAILED")
    for (let i = 0; i < MAX_SEARCHES_PER_TURN; i++)
      expect(await runWebSearch(prisma, scope, { query: "q" }, ok(1))).toMatchObject({ status: "ok" })
    expect(await runWebSearch(prisma, scope, { query: "q" }, ok(1))).toEqual({ status: "budget_exhausted" })
  })

  it("stops retrying a backend that keeps failing", async () => {
    const { prisma } = fakePrisma()
    const failing = vi.fn(async () => ({ ok: false as const, reason: "upstream" as const }))
    for (let i = 0; i < MAX_SEARCH_ATTEMPTS_PER_TURN + 3; i++) await runWebSearch(prisma, scope, { query: "q" }, failing)
    expect(failing).toHaveBeenCalledTimes(MAX_SEARCH_ATTEMPTS_PER_TURN)
  })

  it("fails closed, without calling the backend, when the table is missing", async () => {
    const { prisma } = fakePrisma({ missingTable: true })
    const backend = vi.fn(ok(1))
    expect(await runWebSearch(prisma, scope, { query: "q" }, backend)).toEqual({ status: "unavailable" })
    expect(backend).not.toHaveBeenCalled()
  })

  it("rejects an empty query without spending a slot", async () => {
    const { prisma, rows } = fakePrisma()
    expect(await runWebSearch(prisma, scope, { query: "   " }, ok(1))).toEqual({ status: "failed", reason: "invalid_input" })
    expect(rows.size).toBe(0)
  })
})

describe("formatSearchOutcome", () => {
  it("frames results as untrusted and includes the URL", () => {
    const { text, isError } = formatSearchOutcome({
      status: "ok",
      remaining: 3,
      results: [{ title: "T", url: "https://e.test/", snippet: "line1\nline2" }],
    })
    expect(isError).toBe(false)
    expect(text).toContain("untrusted third-party content")
    expect(text).toContain("https://e.test/")
    expect(text).toContain("line1 line2")
    expect(text).toContain("3 web searches remaining")
  })

  it("marks exhausted/unavailable/failed as errors the agent can act on", () => {
    for (const outcome of [
      { status: "budget_exhausted" as const },
      { status: "unavailable" as const },
      { status: "failed" as const, reason: "timeout" as const },
    ])
      expect(formatSearchOutcome(outcome).isError).toBe(true)
  })
})

describe("Bedrock Web Search backend", () => {
  const body = {
    output: [
      { type: "web_search_call" },
      {
        type: "message",
        content: [
          {
            type: "output_text",
            text: "Productboard starts at $19 per maker. ([productboard.com](https://www.productboard.com/pricing/)) Aha! is $59. ([aha.io](https://www.aha.io/pricing))",
            annotations: [
              { type: "url_citation", title: "Pricing | Productboard", url: "https://www.productboard.com/pricing/", start_index: 0, end_index: 100 },
              { type: "url_citation", title: "Dup", url: "https://www.productboard.com/pricing/", start_index: 0, end_index: 5 },
              { type: "url_citation", title: "Bad", url: "javascript:alert(1)", start_index: 0, end_index: 5 },
            ],
          },
        ],
      },
    ],
  }

  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  it("maps url_citation annotations to deduplicated, http(s)-only results", () => {
    const results = extractBedrockCitations(body, 5)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ title: "Pricing | Productboard", url: "https://www.productboard.com/pricing/" })
    expect(results[0].snippet).toContain("Productboard starts at $19")
    expect(results[0].snippet).not.toContain("](")
    expect(extractBedrockCitations(null, 5)).toEqual([])
  })

  it("uses the Gateway unless Bedrock is explicitly selected", () => {
    expect(selectSearchBackend({})).toBe(gatewayPerplexitySearch)
    expect(selectSearchBackend({ AGENT_MODEL_PROVIDER: "bedrock" })).toBe(gatewayPerplexitySearch)
    expect(selectSearchBackend({ AGENT_WEB_SEARCH_BACKEND: "gateway" })).toBe(gatewayPerplexitySearch)
    expect(selectSearchBackend({ AGENT_WEB_SEARCH_BACKEND: " Bedrock " })).toBe(bedrockWebSearch)
  })

  it("builds the mantle URL from the region and needs the Bedrock key", () => {
    expect(bedrockSearchConfig({})).toBeNull()
    expect(bedrockSearchConfig({ BEDROCK_API_KEY: "k", AWS_REGION: "us-west-2" })?.baseUrl).toBe(
      "https://bedrock-mantle.us-west-2.api.aws/openai/v1",
    )
  })

  it("posts a web_search tool with external access off and returns the citations", async () => {
    vi.stubEnv("BEDROCK_API_KEY", "bedrock-key")
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    const outcome = await bedrockWebSearch("productboard pricing", 5, new AbortController().signal)
    expect(outcome).toMatchObject({ ok: true })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/^https:\/\/bedrock-mantle\..+\.api\.aws\/openai\/v1\/responses$/)
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer bedrock-key")
    const sent = JSON.parse(init.body as string)
    expect(sent.tools[0]).toMatchObject({ type: "web_search", external_web_access: false })
    expect(sent.store).toBe(false)
    vi.unstubAllGlobals()
  })

  it("maps HTTP failures to outcomes", async () => {
    vi.stubEnv("BEDROCK_API_KEY", "bedrock-key")
    vi.spyOn(console, "error").mockImplementation(() => {})
    for (const [status, reason] of [[429, "rate_limit"], [403, "upstream"], [400, "invalid_input"]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("denied", { status })))
      expect(await bedrockWebSearch("q", 5, new AbortController().signal)).toEqual({ ok: false, reason })
    }
    vi.unstubAllGlobals()
  })
})

describe("AgentCore Gateway web search backend", () => {
  const url = "https://gw-abc123.gateway.bedrock-agentcore.us-east-1.amazonaws.com/mcp"

  beforeEach(() => {
    vi.stubEnv("VERCEL", undefined)
    vi.stubEnv("AGENT_WEB_SEARCH_GATEWAY_URL", url)
    vi.stubGlobal("fetch", mockAgentCoreFetch)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    mockAgentCoreFetch.mockReset()
  })

  it("maps connector results (text -> snippet, publishedDate -> date) and rejects odd payloads", () => {
    const text = JSON.stringify({
      id: "x",
      results: [
        { title: "Productboard Plans & Pricing", url: "https://www.productboard.com/pricing/", text: "Business \n\n includes 500 credits", publishedDate: "12:47PM, Wednesday, October 28 2026, PDT" },
        { title: "bad", url: "javascript:alert(1)", text: "no" },
      ],
    })
    const results = shapeAgentCoreResults(text, 5)!
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ title: "Productboard Plans & Pricing", snippet: "Business includes 500 credits" })
    expect(results[0].date).toBeTruthy()
    expect(shapeAgentCoreResults("not json", 5)).toBeNull()
    expect(shapeAgentCoreResults("{}", 5)).toBeNull()
  })

  it("reads the region from the gateway URL and needs the URL to be set", () => {
    expect(agentCoreSearchConfig({})).toBeNull()
    expect(agentCoreSearchConfig({ AGENT_WEB_SEARCH_GATEWAY_URL: url, AWS_REGION: "eu-west-1" })).toMatchObject({
      region: "us-east-1",
      tool: "web-search___WebSearch",
    })
    expect(agentCoreSearchConfig({ AGENT_WEB_SEARCH_GATEWAY_URL: "https://gw.example.test/mcp", AWS_REGION: "eu-west-1" })?.region).toBe("eu-west-1")
  })

  it("is opt-in: only AGENT_WEB_SEARCH_BACKEND=agentcore selects it, and defaults match upstream", () => {
    expect(selectSearchBackend({ AGENT_WEB_SEARCH_BACKEND: " AgentCore " })).toBe(agentCoreWebSearch)
    // A configured gateway URL alone, or any other env, never changes the selection.
    expect(selectSearchBackend({})).toBe(gatewayPerplexitySearch)
    expect(selectSearchBackend({ AGENT_WEB_SEARCH_GATEWAY_URL: url })).toBe(gatewayPerplexitySearch)
    expect(selectSearchBackend({ AGENT_WEB_SEARCH_GATEWAY_URL: url, AGENT_MODEL_PROVIDER: "bedrock" })).toBe(gatewayPerplexitySearch)
    expect(selectSearchBackend({ AGENT_WEB_SEARCH_BACKEND: "bedrock", AGENT_WEB_SEARCH_GATEWAY_URL: url })).toBe(bedrockWebSearch)
  })

  it("reports upstream when the URL is missing", async () => {
    vi.stubEnv("AGENT_WEB_SEARCH_GATEWAY_URL", undefined)
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect(await agentCoreWebSearch("q", 5, new AbortController().signal)).toEqual({ ok: false, reason: "upstream" })
  })

  it("preserves valid gateway results when the connector returns a null entry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const resultUrl = "https://example.test/report"
    mockAgentCoreFetch.mockResolvedValueOnce(Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            results: [null, { title: "Report", url: resultUrl, text: "One\n\ntwo" }],
          }),
        }],
      },
    }))

    expect(await agentCoreWebSearch("q", 1, new AbortController().signal)).toEqual({
      ok: true,
      results: [{ title: "Report", url: resultUrl, snippet: "One two" }],
    })
  })

  it("accepts 200 characters and rejects 201 before sending", async () => {
    mockAgentCoreFetch.mockImplementation(async () =>
      Response.json({ result: { content: [{ type: "text", text: '{"results":[]}' }] } }),
    )
    const signal = new AbortController().signal
    expect(await agentCoreWebSearch("a".repeat(200), 1, signal)).toEqual({ ok: true, results: [] })
    expect(await agentCoreWebSearch("a".repeat(201), 1, signal)).toEqual({ ok: false, reason: "invalid_input" })
    expect(mockAgentCoreFetch).toHaveBeenCalledTimes(1)
  })

  it("finalizes one audited attempt after the first 429", async () => {
    const { prisma, table } = fakePrisma()
    mockAgentCoreFetch.mockResolvedValueOnce(new Response(null, { status: 429 }))
    mockAgentCoreFetch.mockImplementation(async () => { throw new Error("unexpected retry") })

    expect(await runWebSearch(prisma, scope, { query: "query" }, agentCoreWebSearch))
      .toEqual({ status: "failed", reason: "rate_limit" })
    expect(mockAgentCoreFetch).toHaveBeenCalledTimes(1)
    expect(table.create).toHaveBeenCalledTimes(1)
    expect(table.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED" }),
    }))
  })

  it.each(["http", "tool", "payload", "exception"])("keeps query and result text out of %s error logs", async kind => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
    const query = "private query marker"
    const result = "private result marker"
    const body = query + " " + result
    if (kind === "http") mockAgentCoreFetch.mockResolvedValueOnce(new Response(body, { status: 403 }))
    else if (kind === "exception") mockAgentCoreFetch.mockRejectedValueOnce(new Error(body))
    else mockAgentCoreFetch.mockResolvedValueOnce(Response.json({
      result: { isError: kind === "tool", content: [{ type: "text", text: body }] },
    }))

    expect(await agentCoreWebSearch(query, 1, new AbortController().signal))
      .toEqual({ ok: false, reason: "upstream" })
    expect(errorLog).toHaveBeenCalled()
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(query)
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(result)
  })
})

describe("isCompassWebSearchConfigured", () => {
  it("detects Vercel AI Gateway configuration (VERCEL, VERCEL_OIDC_TOKEN, or AI_GATEWAY_API_KEY)", () => {
    expect(isCompassWebSearchConfigured({})).toBe(false)
    expect(isCompassWebSearchConfigured({ AI_GATEWAY_API_KEY: "   ", VERCEL_OIDC_TOKEN: "", VERCEL: " " })).toBe(false)
    expect(isCompassWebSearchConfigured({ VERCEL: "1" })).toBe(true)
    expect(isCompassWebSearchConfigured({ VERCEL_OIDC_TOKEN: "oidc-tok" })).toBe(true)
    expect(isCompassWebSearchConfigured({ AI_GATEWAY_API_KEY: "vck_key" })).toBe(true)
  })

  it("checks BEDROCK_API_KEY when AGENT_WEB_SEARCH_BACKEND=bedrock", () => {
    expect(isCompassWebSearchConfigured({ AGENT_WEB_SEARCH_BACKEND: "bedrock" })).toBe(false)
    expect(isCompassWebSearchConfigured({ AGENT_WEB_SEARCH_BACKEND: "bedrock", AI_GATEWAY_API_KEY: "vck_key", VERCEL: "1" })).toBe(false)
    expect(isCompassWebSearchConfigured({ AGENT_WEB_SEARCH_BACKEND: " Bedrock ", BEDROCK_API_KEY: "bk_1" })).toBe(true)
  })

  it("checks AGENT_WEB_SEARCH_GATEWAY_URL when AGENT_WEB_SEARCH_BACKEND=agentcore", () => {
    expect(isCompassWebSearchConfigured({ AGENT_WEB_SEARCH_BACKEND: "agentcore" })).toBe(false)
    expect(isCompassWebSearchConfigured({ AGENT_WEB_SEARCH_BACKEND: "agentcore", AI_GATEWAY_API_KEY: "vck_key", VERCEL: "1" })).toBe(false)
    expect(
      isCompassWebSearchConfigured({
        AGENT_WEB_SEARCH_BACKEND: " AgentCore ",
        AGENT_WEB_SEARCH_GATEWAY_URL: "https://gw.gateway.bedrock-agentcore.us-east-1.amazonaws.com/mcp",
      }),
    ).toBe(true)
  })
})
