/**
 * lib/agent-thread-spawn-policy.ts: a started thread can do no more than the agent that started it. The pure rule is checked against
 * every privilege dimension on its own (so dropping any one comparison fails a named test), and the loader against a faked database.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

const m = vi.hoisted(() => ({ granted: vi.fn(), sandboxClass: vi.fn() }))
vi.mock("@/lib/agent-access", () => ({ liveGrantedWorkspaceIds: m.granted }))
vi.mock("@/lib/agent-sandbox-class", () => ({ readAgentSandboxClass: m.sandboxClass }))

import { escalationReason, loadAgentPrivilege, type AgentPrivilege } from "@/lib/agent-thread-spawn-policy"

const WS = "11111111-1111-4111-8111-111111111111"
const USER = "22222222-2222-4222-8222-222222222222"
const base: AgentPrivilege = { writesWorkspace: true, sandboxClass: "STANDARD", usesOwnerConnectors: false, orgAdminGrants: new Set() }

describe("escalationReason (pure)", () => {
  it("allows an identical agent and a strictly weaker one", () => {
    expect(escalationReason(base, base)).toBeNull()
    expect(escalationReason({ ...base, sandboxClass: "DEVELOPER", usesOwnerConnectors: true, orgAdminGrants: new Set(["o:X"]) }, base)).toBeNull()
  })
  it("refuses a target that can write when the caller cannot", () => {
    expect(escalationReason({ ...base, writesWorkspace: false }, base)).toMatch(/write/)
  })
  it("refuses a target in a more capable sandbox (STANDARD caller, DEVELOPER target)", () => {
    expect(escalationReason(base, { ...base, sandboxClass: "DEVELOPER" })).toMatch(/sandbox/)
  })
  it("allows DEVELOPER to start DEVELOPER and STANDARD", () => {
    const dev = { ...base, sandboxClass: "DEVELOPER" as const }
    expect(escalationReason(dev, dev)).toBeNull()
    expect(escalationReason(dev, base)).toBeNull()
  })
  it("refuses a target that can use the person's connected accounts when the caller cannot", () => {
    expect(escalationReason(base, { ...base, usesOwnerConnectors: true })).toMatch(/connected accounts/)
  })
  it("refuses a target holding any org admin grant the caller lacks, per organization and capability", () => {
    expect(escalationReason(base, { ...base, orgAdminGrants: new Set(["org1:SCORING_MODEL_ADMIN"]) })).toMatch(/admin/)
    const caller = { ...base, orgAdminGrants: new Set(["org1:SCORING_MODEL_ADMIN"]) }
    expect(escalationReason(caller, { ...base, orgAdminGrants: new Set(["org2:SCORING_MODEL_ADMIN"]) })).toMatch(/admin/)
    expect(escalationReason(caller, { ...base, orgAdminGrants: new Set(["org1:SCORING_MODEL_ADMIN"]) })).toBeNull()
  })
})

describe("loadAgentPrivilege", () => {
  const prisma = { agentOrgAdminGrant: { findMany: vi.fn() } }
  beforeEach(() => {
    vi.resetAllMocks()
    m.granted.mockResolvedValue([WS])
    m.sandboxClass.mockResolvedValue("STANDARD")
    prisma.agentOrgAdminGrant.findMany.mockResolvedValue([])
  })
  const agent = { id: "a", status: "ACTIVE", ownerType: "USER", ownerUserId: USER, ownerWorkspaceId: null }

  it("reads WRITE access for THIS workspace only, the sandbox class, owner-connector use, and live org admin grants", async () => {
    m.granted.mockResolvedValue(["some-other-workspace"])
    m.sandboxClass.mockResolvedValue("DEVELOPER")
    prisma.agentOrgAdminGrant.findMany.mockResolvedValue([{ organizationId: "org1", capability: "SCORING_MODEL_ADMIN" }])
    const privilege = await loadAgentPrivilege(prisma as never, agent as never, { userId: USER, workspaceId: WS })
    expect(m.granted).toHaveBeenCalledWith(agent, "WRITE")
    expect(prisma.agentOrgAdminGrant.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { agentId: "a", revokedAt: null } }))
    expect(privilege).toEqual({ writesWorkspace: false, sandboxClass: "DEVELOPER", usesOwnerConnectors: true, orgAdminGrants: new Set(["org1:SCORING_MODEL_ADMIN"]) })
  })
  it("a shared (workspace-owned) agent never uses the person's connectors", async () => {
    const shared = { ...agent, ownerType: "WORKSPACE", ownerUserId: null, ownerWorkspaceId: WS }
    expect((await loadAgentPrivilege(prisma as never, shared as never, { userId: USER, workspaceId: WS })).usesOwnerConnectors).toBe(false)
  })
})
