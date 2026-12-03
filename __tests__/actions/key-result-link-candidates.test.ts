import { beforeEach, describe, expect, it, vi } from "vitest"

const { mockRequireProductEntity, mockPointers, prisma } = vi.hoisted(() => ({
  mockRequireProductEntity: vi.fn(),
  mockPointers: vi.fn(),
  prisma: {
    opportunity: { findMany: vi.fn() },
    solution: { findMany: vi.fn() },
    keyResult: { findMany: vi.fn() },
  },
}))

vi.mock("@/lib/db", () => ({ default: () => prisma }))
vi.mock("@/lib/product-action-auth", () => ({ requireProductEntity: mockRequireProductEntity }))
vi.mock("@/lib/typed-links", () => ({ getOpportunityKeyResultPointers: mockPointers }))

import { listKeyResultLinkCandidates } from "@/app/[orgSlug]/[workspaceSlug]/discovery/key-result-link-actions"

beforeEach(() => {
  vi.clearAllMocks()
  mockRequireProductEntity.mockResolvedValue({ workspaceId: "ws-1" })
  prisma.opportunity.findMany.mockResolvedValue([
    { id: "opp-here", title: "Already here" },
    { id: "opp-free", title: "Unlinked" },
    { id: "opp-elsewhere", title: "Elsewhere" },
  ])
  prisma.solution.findMany.mockResolvedValue([{ id: "sol-1", title: "Fix" }])
  prisma.keyResult.findMany.mockResolvedValue([{ id: "kr-other", title: "Other KR" }])
  mockPointers.mockResolvedValue(new Map([["opp-here", "kr-1"], ["opp-free", null], ["opp-elsewhere", "kr-other"]]))
})

describe("listKeyResultLinkCandidates", () => {
  it("derives the workspace from the authorized Key Result and scopes every read to it", async () => {
    await listKeyResultLinkCandidates("kr-1")
    expect(mockRequireProductEntity).toHaveBeenCalledWith("keyResult", "kr-1")
    expect(prisma.opportunity.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId: "ws-1", status: { not: "ARCHIVED" } } }))
    expect(prisma.solution.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId: "ws-1", status: { not: "KILLED" } } }))
    expect(mockPointers).toHaveBeenCalledWith(prisma, "ws-1", expect.arrayContaining([{ id: "opp-free", title: "Unlinked" }]))
  })

  it("excludes opportunities already under this Key Result and names the Key Result of the others", async () => {
    const result = await listKeyResultLinkCandidates("kr-1")
    expect(result.opportunities).toEqual([
      { id: "opp-free", title: "Unlinked", otherKeyResultTitle: null },
      { id: "opp-elsewhere", title: "Elsewhere", otherKeyResultTitle: "Other KR" },
    ])
    expect(result.solutions).toEqual([{ id: "sol-1", title: "Fix" }])
    expect(prisma.keyResult.findMany).toHaveBeenCalledWith({ where: { id: { in: ["kr-other"] } }, select: { id: true, title: true } })
  })

  it("skips the Key Result title lookup when every opportunity is free or already here", async () => {
    mockPointers.mockResolvedValue(new Map([["opp-here", "kr-1"], ["opp-free", null], ["opp-elsewhere", null]]))
    await listKeyResultLinkCandidates("kr-1")
    expect(prisma.keyResult.findMany).not.toHaveBeenCalled()
  })

  it("returns nothing and reads nothing when the caller is not authorized", async () => {
    mockRequireProductEntity.mockRejectedValue(new Error("Entity not found or access denied"))
    await expect(listKeyResultLinkCandidates("kr-foreign")).rejects.toThrow("access denied")
    expect(prisma.opportunity.findMany).not.toHaveBeenCalled()
    expect(prisma.solution.findMany).not.toHaveBeenCalled()
  })
})
