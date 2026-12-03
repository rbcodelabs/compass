import { beforeEach, describe, expect, it, vi } from "vitest"

const mockAuth = vi.fn()
vi.mock("@/auth", () => ({ auth: () => mockAuth() }))
vi.mock("@/lib/db", () => ({ default: () => ({}) }))
const access = vi.hoisted(() => ({ resolve: vi.fn(), where: vi.fn() }))
vi.mock("@/lib/agent-conversation-access", () => ({
  resolveConversationAccess: access.resolve,
  accessibleConversationsWhere: access.where,
}))
const lineage = vi.hoisted(() => ({ visible: vi.fn() }))
vi.mock("@/lib/links/thread-links", () => ({ visibleLineage: lineage.visible }))

import { GET } from "@/app/api/agent/conversations/[conversationId]/lineage/route"

const WORKSPACE = "0b6f3c9e-6a1d-4c1e-9d3a-2f0c8e7b5a41"
const CONVERSATION = "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b312"
const ctx = (id = CONVERSATION) => ({ params: Promise.resolve({ conversationId: id }) })
const url = (ws: string | null = WORKSPACE) => "http://localhost/api/agent/conversations/" + CONVERSATION + "/lineage" + (ws ? "?workspaceId=" + ws : "")

beforeEach(() => {
  vi.resetAllMocks()
  mockAuth.mockResolvedValue({ user: { id: "user-1" } })
  access.resolve.mockResolvedValue({ role: "OWNER", ownerUserId: "user-1" })
  access.where.mockReturnValue({ workspaceId: WORKSPACE, OR: [{ userId: "user-1" }] })
  lineage.visible.mockResolvedValue({ parent: null, children: [] })
})

describe("conversation lineage route", () => {
  it("refuses the anonymous, requires a workspace, and 404s a bad id", async () => {
    mockAuth.mockResolvedValueOnce(null)
    expect((await GET(new Request(url()), ctx())).status).toBe(401)
    expect((await GET(new Request(url(null)), ctx())).status).toBe(400)
    expect((await GET(new Request(url("not-a-uuid")), ctx())).status).toBe(400)
    expect((await GET(new Request(url()), ctx("not-a-uuid"))).status).toBe(404)
    expect(lineage.visible).not.toHaveBeenCalled()
  })

  it("404s a conversation the caller cannot open, without reading its lineage", async () => {
    access.resolve.mockResolvedValue(null)
    expect((await GET(new Request(url()), ctx())).status).toBe(404)
    expect(lineage.visible).not.toHaveBeenCalled()
  })

  it("checks access and reads lineage filtered by the signed-in user's accessibleConversationsWhere (no interviews)", async () => {
    const parent = { id: "p", title: "Root", status: "RUNNING" }
    lineage.visible.mockResolvedValue({ parent, children: [{ id: "c", title: "Kid", status: null }] })
    const response = await GET(new Request(url()), ctx())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ parent, children: [{ id: "c", title: "Kid", status: null }] })
    expect(access.resolve).toHaveBeenCalledWith(expect.anything(), { conversationId: CONVERSATION, workspaceId: WORKSPACE, userId: "user-1" })
    expect(access.where).toHaveBeenCalledWith(WORKSPACE, "user-1")
    expect(lineage.visible).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: WORKSPACE,
      conversationId: CONVERSATION,
      visibleWhere: { workspaceId: WORKSPACE, OR: [{ userId: "user-1" }], interviewProcessingJson: null },
    })
  })
})
