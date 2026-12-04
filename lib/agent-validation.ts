/**
 * Shared input validators for Agent fields, used by both the Settings > Agents server actions
 * (app/settings/agents/actions.ts) and the Agent MCP tools (lib/agent-mcp-tools.ts), so the two
 * write paths can never drift on what counts as a valid name, description, instructions blob or
 * invoke policy.
 */
import type { AgentInvokePolicy } from "@/lib/agent-ownership"

/** The turn route forwards at most this much; storing more would be silently cut. */
export const MAX_INSTRUCTIONS_LENGTH = 8000
export const INVOKE_POLICIES: readonly AgentInvokePolicy[] = ["WORKSPACE_MEMBERS", "ADMINS", "OWNER"]

export function nameValue(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120) throw new Error("Name must contain 1-120 characters")
  return value.trim()
}

export function descriptionValue(value?: unknown): string | null {
  if (value !== undefined && value !== null && (typeof value !== "string" || value.length > 2000)) throw new Error("Description must be at most 2000 characters")
  return (value as string | undefined)?.trim() || null
}

export function instructionsValue(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "string" || value.length > MAX_INSTRUCTIONS_LENGTH) throw new Error("Instructions must be at most " + MAX_INSTRUCTIONS_LENGTH + " characters")
  return value.trim() || null
}

export function invokePolicyValue(value: unknown): AgentInvokePolicy | null {
  if (value === undefined || value === null) return null
  if (!INVOKE_POLICIES.includes(value as AgentInvokePolicy)) throw new Error("Invalid invoke policy")
  return value as AgentInvokePolicy
}

/** A Prisma error caused by migration 098 columns not existing yet on this database. */
export function isMissingColumn(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "P2022" || error.code === "P2021")
}
