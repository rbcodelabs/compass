import { beforeEach, describe, expect, it, vi } from "vitest"

const { mockRequireProductEntity, mockRequireWorkspaceBySlug, mockEligibleObjectives, mockEligibleKeyResults, mockSetParent, prisma } = vi.hoisted(() => ({
  mockRequireProductEntity: vi.fn(),
  mockRequireWorkspaceBySlug: vi.fn(),
  mockEligibleObjectives: vi.fn(),
  mockEligibleKeyResults: vi.fn(),
  mockSetParent: vi.fn(),
  prisma: {
    keyResult: { findUnique: vi.fn() },
    objective: { findUnique: vi.fn() },
    opportunity: { findMany: vi.fn() },
  },
}))

vi.mock("@/lib/db", () => ({ default: () => prisma }))
vi.mock("@/lib/product-action-auth", () => ({ requireProductEntity: mockRequireProductEntity, requireProductWorkspaceBySlug: mockRequireWorkspaceBySlug }))
vi.mock("@/lib/okr-hierarchy", () => ({ getEligibleSupportingObjectives: mockEligibleObjectives, getEligibleParentKeyResults: mockEligibleKeyResults }))
vi.mock("@/app/[orgSlug]/[workspaceSlug]/okrs/actions", () => ({ setObjectiveParentKR: mockSetParent }))

import {
  listParentKeyResultCandidates,
  listSupportingObjectiveCandidates,
  setObjectiveParentLink,
  setSupportingObjectiveLink,
} from "@/app/[orgSlug]/[workspaceSlug]/okrs/hierarchy-link-actions"
import { listFeedbackOpportunityCandidates } from "@/app/[orgSlug]/[workspaceSlug]/feedback/link-candidates"

beforeEach(() => {
  vi.clearAllMocks()
  mockRequireProductEntity.mockResolvedValue({ workspaceId: "ws-1" })
  mockRequireWorkspaceBySlug.mockResolvedValue("ws-1")
})

describe("listSupportingObjectiveCandidates", () => {
  it("lists eligible objectives for the Key Result's cycle, excluding the Key Result's own objective", async () => {
    prisma.keyResult.findUnique.mockResolvedValue({ objectiveId: "obj-own", objective: { cycleId: "cycle-year" } })
    mockEligibleObjectives.mockResolvedValue([
      { id: "obj-own", title: "Own", cycleTitle: "2026" },
      { id: "obj-q1", title: "Q1 aim", cycleTitle: "Q1" },
      { id: "obj-none", title: "No cycle", cycleTitle: "" },
    ])
    const result = await listSupportingObjectiveCandidates("kr-1")
    expect(mockRequireProductEntity).toHaveBeenCalledWith("keyResult", "kr-1")
    expect(mockEligibleObjectives).toHaveBeenCalledWith("ws-1", "cycle-year")
    expect(result).toEqual([
      { id: "obj-q1", title: "Q1 aim", hint: "Q1" },
      { id: "obj-none", title: "No cycle", hint: null },
    ])
  })

  it("returns nothing when the Key Result row is gone", async () => {
    prisma.keyResult.findUnique.mockResolvedValue(null)
    expect(await listSupportingObjectiveCandidates("kr-1")).toEqual([])
    expect(mockEligibleObjectives).not.toHaveBeenCalled()
  })

  it("does not read anything when the caller is not authorized", async () => {
    mockRequireProductEntity.mockRejectedValue(new Error("Entity not found or access denied"))
    await expect(listSupportingObjectiveCandidates("kr-x")).rejects.toThrow("access denied")
    expect(prisma.keyResult.findUnique).not.toHaveBeenCalled()
  })
})

describe("listParentKeyResultCandidates", () => {
  it("excludes the objective itself and joins the objective and cycle titles as the hint", async () => {
    prisma.objective.findUnique.mockResolvedValue({ cycleId: "cycle-q1" })
    mockEligibleKeyResults.mockResolvedValue([
      { id: "kr-1", title: "Revenue", objectiveTitle: "Grow", cycleTitle: "2026" },
      { id: "kr-2", title: "Loose", objectiveTitle: "", cycleTitle: "" },
    ])
    const result = await listParentKeyResultCandidates("obj-1")
    expect(mockRequireProductEntity).toHaveBeenCalledWith("objective", "obj-1")
    expect(mockEligibleKeyResults).toHaveBeenCalledWith("ws-1", "cycle-q1", { excludeObjectiveId: "obj-1" })
    expect(result).toEqual([
      { id: "kr-1", title: "Revenue", hint: "Grow · 2026" },
      { id: "kr-2", title: "Loose", hint: null },
    ])
  })

  it("returns nothing when the objective row is gone", async () => {
    prisma.objective.findUnique.mockResolvedValue(null)
    expect(await listParentKeyResultCandidates("obj-1")).toEqual([])
  })
})

describe("setSupportingObjectiveLink / setObjectiveParentLink", () => {
  it("links an objective under a Key Result and unlinks by clearing the parent", async () => {
    mockSetParent.mockResolvedValue(undefined)
    expect(await setSupportingObjectiveLink("acme", "core", "kr-1", "obj-1", true)).toEqual({ ok: true })
    expect(mockSetParent).toHaveBeenLastCalledWith("obj-1", "kr-1", "acme", "core")
    expect(await setSupportingObjectiveLink("acme", "core", "kr-1", "obj-1", false)).toEqual({ ok: true })
    expect(mockSetParent).toHaveBeenLastCalledWith("obj-1", null, "acme", "core")
  })

  it("sets and clears the Key Result an objective supports", async () => {
    mockSetParent.mockResolvedValue(undefined)
    await setObjectiveParentLink("acme", "core", "obj-1", "kr-9")
    expect(mockSetParent).toHaveBeenLastCalledWith("obj-1", "kr-9", "acme", "core")
    await setObjectiveParentLink("acme", "core", "obj-1", null)
    expect(mockSetParent).toHaveBeenLastCalledWith("obj-1", null, "acme", "core")
  })

  it("turns a rejected hierarchy rule into { ok: false } with the rule's message instead of throwing", async () => {
    mockSetParent.mockRejectedValue(new Error("A cycle cannot support a longer cycle"))
    expect(await setObjectiveParentLink("acme", "core", "obj-1", "kr-9")).toEqual({ ok: false, error: "A cycle cannot support a longer cycle" })
    mockSetParent.mockRejectedValue("boom")
    expect(await setSupportingObjectiveLink("acme", "core", "kr-1", "obj-1", true)).toEqual({ ok: false, error: "Could not update the hierarchy." })
  })
})

describe("listFeedbackOpportunityCandidates", () => {
  it("scopes opportunities to the workspace derived from the member's slug pair and hides archived ones", async () => {
    prisma.opportunity.findMany.mockResolvedValue([{ id: "opp-1", title: "Slow checkout" }])
    expect(await listFeedbackOpportunityCandidates("acme", "core")).toEqual([{ id: "opp-1", title: "Slow checkout", hint: null }])
    expect(mockRequireWorkspaceBySlug).toHaveBeenCalledWith("acme", "core")
    expect(prisma.opportunity.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId: "ws-1", status: { not: "ARCHIVED" } } }))
  })

  it("reads nothing for a non-member", async () => {
    mockRequireWorkspaceBySlug.mockRejectedValue(new Error("Workspace not found or access denied"))
    await expect(listFeedbackOpportunityCandidates("acme", "core")).rejects.toThrow("access denied")
    expect(prisma.opportunity.findMany).not.toHaveBeenCalled()
  })
})
