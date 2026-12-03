/**
 * Regression test for the threads_* / notify_workspace_orchestrator MCP tool
 * suite (lib/orchestrator/mcp-tools.ts).
 *
 * Every tool in this suite is registered with TOOL_OUTPUT_SCHEMA (see
 * app/api/mcp/route.ts: registerOrchestratorMcpTools(register,
 * TOOL_OUTPUT_SCHEMA)), so per the MCP SDK validateToolOutput, every
 * returned result MUST carry a structuredContent that validates against
 * that schema, on every return path (success and error alike). The local
 * jsonToolResult/textToolResult helpers used to omit structuredContent
 * entirely, which the SDK rejected with an error such as:
 *
 *   Tool threads_list has an output schema but no structured content was
 *   provided
 *
 * These tests exercise both helpers (via the exported handlers, without a
 * real database) and assert the fixed envelope shape.
 */
import { describe, it, expect } from "vitest"
import { z } from "zod"
import { TOOL_OUTPUT_SCHEMA } from "@/lib/mcp-output"
import {
  handleThreadsList,
  handleThreadsGetCurrent,
  handleNotifyWorkspaceOrchestrator,
  type OrchestratorToolDeps,
} from "@/lib/orchestrator/mcp-tools"
import type { CallingThreadContext } from "@/lib/orchestrator/scope"

const outputSchema = z.object(TOOL_OUTPUT_SCHEMA)

const baseCaller: CallingThreadContext = {
  runId: "run-1",
  conversationId: "11111111-1111-1111-1111-111111111111",
  workspaceId: "22222222-2222-2222-2222-222222222222",
  userId: "33333333-3333-3333-3333-333333333333",
  agentId: null,
  squadId: null,
  orchestrator: null,
}

function makeDeps(overrides: Partial<OrchestratorToolDeps> = {}): OrchestratorToolDeps {
  const conversation = {
    id: baseCaller.conversationId,
    title: "Test thread",
    squadId: null,
    summary: null,
    prUrl: null,
    archivedAt: null,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    _count: { messages: 0 },
  }
  // Minimal stand-in for AppPrismaClient: only the delegate methods that
  // loadThreadSnapshotsForCaller actually calls for a non-orchestrator caller.
  const prisma = {
    agentConversation: { findMany: async () => [conversation] },
    agentRun: { findMany: async () => [] },
    agentConversationReview: { findMany: async () => [] },
    agentConversationSupervision: { findMany: async () => [] },
    agentInboxItem: { findMany: async () => [] },
    agentScheduledWakeup: { findMany: async () => [] },
    agentOrchestrator: { findMany: async () => [] },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
  return {
    prisma,
    resolveCaller: async () => baseCaller,
    ...overrides,
  }
}

describe("orchestrator mcp-tools structured output envelope", () => {
  it("handleThreadsList (jsonToolResult success path) returns a structuredContent that validates against TOOL_OUTPUT_SCHEMA", async () => {
    const result = await handleThreadsList({}, makeDeps())
    expect(result.structuredContent).toBeDefined()
    const parsed = outputSchema.safeParse(result.structuredContent)
    expect(parsed.success).toBe(true)
    expect(result.structuredContent.ok).toBe(true)
    // message mirrors the text content block verbatim
    expect(result.structuredContent.message).toBe(result.content[0].text)
    expect((result.structuredContent.data as { threads: unknown[] }).threads).toHaveLength(1)
  })

  it("handleThreadsGetCurrent (jsonToolResult error path) still returns a valid structuredContent with ok=false", async () => {
    const result = await handleThreadsGetCurrent(
      makeDeps({
        resolveCaller: async () => {
          throw new Error("boom")
        },
      }),
    )
    expect(result.isError).toBe(true)
    const parsed = outputSchema.safeParse(result.structuredContent)
    expect(parsed.success).toBe(true)
    expect(result.structuredContent.ok).toBe(false)
    expect(result.structuredContent.message).toBe(result.content[0].text)
  })

  it("handleNotifyWorkspaceOrchestrator (textToolResult path) returns a valid structuredContent with data=null", async () => {
    // Caller is not an enabled Squad orchestrator -> hits the early
    // textToolResult(..., true) refusal before any further DB access.
    const result = await handleNotifyWorkspaceOrchestrator(
      { kind: "error", subject: "s", summary: "x" },
      makeDeps(),
    )
    expect(result.isError).toBe(true)
    const parsed = outputSchema.safeParse(result.structuredContent)
    expect(parsed.success).toBe(true)
    expect(result.structuredContent.ok).toBe(false)
    expect(result.structuredContent.data).toBeNull()
    expect(result.structuredContent.message).toBe(result.content[0].text)
  })
})
