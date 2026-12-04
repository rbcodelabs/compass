"use client"

import { useEffect, useState } from "react"
import type { AgentHarness } from "@/lib/agent-harness-resolve"

/** `model` is the model the agent runs on here (null = the deployment default). */
export type AgentChoice = { id: string; name: string; shared: boolean; model?: string | null; harness?: AgentHarness | null }
export type ModelChoice = { value: string; label: string; harness?: AgentHarness }
/** A third-party account the signed-in user has connected (Settings → Agents). `access` is the connected access-level id, if any. */
export type ConnectorChoice = { slug: string; name: string; access: string | null }
export type AgentChoices = {
  connectors: ConnectorChoice[]
  agents: AgentChoice[]
  defaultAgentId: string | null
  /** The models a turn may be pinned to; empty = the deployment cannot honour a choice, so there is no model picker. */
  models: ModelChoice[]
  /** What a turn runs on when neither the user nor the agent picks a model. */
  deploymentModel: string | null
  /** A human label for every model id the client may display, besides the options themselves. */
  modelLabels: Record<string, string>
  /** False until the lookup has answered (it stays false if it fails). */
  loaded: boolean
}

const NONE: AgentChoices = { connectors: [], agents: [], defaultAgentId: null, models: [], deploymentModel: null, modelLabels: {}, loaded: false }

/**
 * The agents a member can pick in a workspace plus the resolved default (GET /api/agent/choices). Starts empty and stays
 * empty on any failure: the pickers then look and behave exactly as they did before cloud agents existed.
 */
export function useAgentChoices(target: { workspaceId: string } | { orgSlug: string; workspaceSlug: string }): AgentChoices {
  // Tagged with the lookup it answered, so a workspace change reads as "not loaded" at once instead of flashing the old
  // workspace's agents and models (or judging a remembered pick against them) until the new answer arrives.
  const [answer, setAnswer] = useState<{ key: string; choices: AgentChoices } | null>(null)
  const query = "workspaceId" in target ? new URLSearchParams({ workspaceId: target.workspaceId }) : new URLSearchParams({ orgSlug: target.orgSlug, workspaceSlug: target.workspaceSlug })
  const key = query.toString()
  const choices = answer?.key === key ? answer.choices : NONE
  useEffect(() => {
    if (typeof fetch !== "function") return
    let cancelled = false
    void (async () => {
      try {
        const response = await fetch(`/api/agent/choices?${key}`)
        if (!response?.ok) return
        const body = (await response.json()) as Partial<AgentChoices>
        if (!cancelled && Array.isArray(body.agents)) {
          setAnswer({ key, choices: {
            agents: body.agents,
            connectors: Array.isArray(body.connectors) ? body.connectors : [],
            defaultAgentId: body.defaultAgentId ?? null,
            models: Array.isArray(body.models) ? body.models : [],
            deploymentModel: body.deploymentModel ?? null,
            modelLabels: body.modelLabels && typeof body.modelLabels === "object" ? body.modelLabels : {},
            loaded: true,
          } })
        }
      } catch {
        // Degraded to "no agents": the built-in agent still works.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [key])
  return choices
}
