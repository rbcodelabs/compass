/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed Prisma mock arguments and tool-result payloads */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { runWithMcpActor } from "@/lib/mcp-authz"
import { resetAgentColumnsAvailabilityCache } from "@/lib/agent-ownership"

const WS = "11111111-1111-4111-8111-111111111111"
const OTHER_WS = "22222222-2222-4222-8222-222222222222"
const AGENT_ID = "33333333-3333-4333-8333-333333333333"
const USER_ID = "44444444-4444-4444-8444-444444444444"

// Prisma transaction method name begins with a dollar sign. The key below is built from a
// char code so this source file does not place a literal dollar sign next to a quote mark.
const TRANSACTION_KEY = String.fromCharCode(36) + "transaction"

const mockPrisma = {
  agent: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  agentWorkspaceGrant: { create: vi.fn() },
} as { [key: string]: any }
mockPrisma[TRANSACTION_KEY] = vi.fn()
vi.mock("@/lib/db", () => ({ default: () => mockPrisma }))

const mod = await import("@/lib/agent-mcp-tools")
const listAgentsTool = mod.listAgentsTool
const getAgentTool = mod.getAgentTool
const createAgentTool = mod.createAgentTool
const updateAgentTool = mod.updateAgentTool

function asHuman(fn: () => any): any {
  return runWithMcpActor({ userId: USER_ID, purpose: "USER" } as any, fn)
}
function asService(fn: () => any): any {
  return runWithMcpActor({ userId: null, purpose: "SERVICE" } as any, fn)
}

function workspaceAgentRow(overrides: { [key: string]: unknown }) {
  return Object.assign(
    {
      id: AGENT_ID,
      ownerUserId: null,
      name: "Release Notes Bot",
      description: "Drafts release notes",
      status: "ACTIVE",
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
      kind: "CLOUD",
      ownerType: "WORKSPACE",
      ownerWorkspaceId: WS,
      instructions: "Summarize merged PRs",
      model: "claude-sonnet-5",
      invokePolicy: "WORKSPACE_MEMBERS",
      maxConcurrentRuns: null,
      maxRunsPerDay: null,
    },
    overrides
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  resetAgentColumnsAvailabilityCache()
  mockPrisma[TRANSACTION_KEY].mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mockPrisma))
})

describe("listAgentsTool", () => {
  it("reports no agents, and does not confuse that with personal agents", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([])

    const result = await listAgentsTool({ workspaceId: WS })

    expect(result.structuredContent.data).toEqual({ items: [], count: 0 })
    expect(result.content[0].text).toContain("No shared workspace agents")
  })

  it("lists only agents owned by this workspace, even if the database returned others", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([
      workspaceAgentRow({}),
      workspaceAgentRow({ id: "other-ws-agent", ownerWorkspaceId: OTHER_WS }),
    ])

    const result = await listAgentsTool({ workspaceId: WS })

    expect(result.structuredContent.data).toMatchObject({ count: 1 })
    const items = (result.structuredContent.data as { items: { id: string }[] }).items
    expect(items.map((a) => a.id)).toEqual([AGENT_ID])
  })
})

describe("getAgentTool", () => {
  it("fails closed with a not-found message when the agent does not exist", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(null)

    const result = await getAgentTool({ workspaceId: WS, agentId: AGENT_ID })

    expect(result.structuredContent.ok).toBe(false)
    expect(result.content[0].text).toContain("not found")
  })

  it("reports the same not-found message for an agent owned by another workspace", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(workspaceAgentRow({ ownerWorkspaceId: OTHER_WS }))

    const result = await getAgentTool({ workspaceId: WS, agentId: AGENT_ID })

    expect(result.structuredContent.ok).toBe(false)
    expect(result.content[0].text).toContain("not found")
  })

  it("returns full detail plus effective run caps for a workspace agent", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(workspaceAgentRow({}))

    const result = await getAgentTool({ workspaceId: WS, agentId: AGENT_ID })

    expect(result.structuredContent.ok).toBe(true)
    expect(result.structuredContent.data).toMatchObject({
      id: AGENT_ID,
      name: "Release Notes Bot",
      invokePolicy: "WORKSPACE_MEMBERS",
      maxConcurrentRuns: null,
      maxRunsPerDay: null,
    })
    expect(result.content[0].text).toContain("Release Notes Bot")
  })
})

describe("createAgentTool", () => {
  it("refuses to create an agent for a non-human (SERVICE) actor", async () => {
    const result = await asService(() => createAgentTool({ workspaceId: WS, name: "Bot" }))

    expect(result.structuredContent.ok).toBe(false)
    expect(result.content[0].text).toContain("human administrator")
    expect(mockPrisma.agent.create).not.toHaveBeenCalled()
  })

  it("rejects an invalid access level before touching the database", async () => {
    const result = await asHuman(() => createAgentTool({ workspaceId: WS, name: "Bot", access: "DELETE" as never }))

    expect(result.structuredContent.ok).toBe(false)
    expect(result.content[0].text).toContain("Invalid access")
    expect(mockPrisma.agent.create).not.toHaveBeenCalled()
  })

  it("creates a WORKSPACE-owned agent and grants it access, atomically", async () => {
    mockPrisma.agent.create.mockResolvedValue(workspaceAgentRow({}))
    mockPrisma.agentWorkspaceGrant.create.mockResolvedValue({ id: "grant-id" })

    const result = await asHuman(() =>
      createAgentTool({ workspaceId: WS, name: "  Release Notes Bot  ", instructions: "Summarize merged PRs" })
    )

    expect(result.structuredContent.ok).toBe(true)
    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: "Release Notes Bot",
          kind: "CLOUD",
          ownerType: "WORKSPACE",
          ownerUserId: null,
          ownerWorkspaceId: WS,
          invokePolicy: "WORKSPACE_MEMBERS",
        }),
      })
    )
    expect(mockPrisma.agentWorkspaceGrant.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ agentId: AGENT_ID, workspaceId: WS, access: "READ", grantedByUserId: USER_ID }) })
    )
    expect(result.content[0].text).toContain("Shared workspace agent created")
  })

  it("surfaces a clear message when migration 098 has not run yet", async () => {
    mockPrisma.agent.create.mockRejectedValue({ code: "P2022" })

    const result = await asHuman(() => createAgentTool({ workspaceId: WS, name: "Bot" }))

    expect(result.structuredContent.ok).toBe(false)
    expect(result.content[0].text).toContain("pending migration")
  })
})

describe("updateAgentTool", () => {
  it("refuses to edit an agent for a non-human (SERVICE) actor", async () => {
    const result = await asService(() => updateAgentTool({ workspaceId: WS, agentId: AGENT_ID, name: "New name" }))

    expect(result.structuredContent.ok).toBe(false)
    expect(result.content[0].text).toContain("human administrator")
    expect(mockPrisma.agent.update).not.toHaveBeenCalled()
  })

  it("fails closed when the agent does not belong to this workspace", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(null)

    const result = await asHuman(() => updateAgentTool({ workspaceId: WS, agentId: AGENT_ID, name: "New name" }))

    expect(result.structuredContent.ok).toBe(false)
    expect(result.content[0].text).toContain("not found")
    expect(mockPrisma.agent.update).not.toHaveBeenCalled()
  })

  it("updates only the fields supplied, and re-reads the agent afterward", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(workspaceAgentRow({}))
    mockPrisma.agent.update.mockResolvedValue({ id: AGENT_ID })

    const result = await asHuman(() => updateAgentTool({ workspaceId: WS, agentId: AGENT_ID, status: "SUSPENDED" }))

    expect(mockPrisma.agent.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: AGENT_ID }, data: expect.objectContaining({ status: "SUSPENDED" }) })
    )
    expect(mockPrisma.agent.update.mock.calls[0][0].data).not.toHaveProperty("name")
    expect(result.structuredContent.ok).toBe(true)
  })

  it("rejects a status outside ACTIVE/SUSPENDED", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(workspaceAgentRow({}))

    await expect(asHuman(() => updateAgentTool({ workspaceId: WS, agentId: AGENT_ID, status: "DELETED" as never }))).rejects.toThrow(
      "Invalid agent status"
    )
    expect(mockPrisma.agent.update).not.toHaveBeenCalled()
  })

  it("rejects a run cap outside its ceiling before writing", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(workspaceAgentRow({}))

    await expect(asHuman(() => updateAgentTool({ workspaceId: WS, agentId: AGENT_ID, maxConcurrentRuns: 0 }))).rejects.toThrow(
      "Concurrent run limit must be a whole number"
    )
    expect(mockPrisma.agent.update).not.toHaveBeenCalled()
  })
})
