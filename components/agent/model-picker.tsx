"use client"

import { useCallback, useEffect, useState } from "react"
import { Sparkles } from "lucide-react"
import { ChoiceChip, type ChoiceOption } from "@/components/agent/composer/choice-chip"
import type { AgentChoices } from "@/components/agent/use-agent-choices"
import { AGENT_HARNESS_LABELS, inferHarnessFromModel, type AgentHarness } from "@/lib/agent-harness-resolve"

/** Remembered per user per workspace, in this browser only: a preference, not data. */
export function modelPickStorageKey(userId: string, workspaceId: string): string {
  return `compass:agent-model:${userId}:${workspaceId}`
}

function readStored(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? ""
  } catch {
    return ""
  }
}

function writeStored(key: string, value: string) {
  try {
    if (value) window.localStorage.setItem(key, value)
    else window.localStorage.removeItem(key)
  } catch {
    // Private mode or a full quota: the pick still holds for this page view.
  }
}

/** The label for a model id: an option's own label, else the label the server sent for it, else the bare id. */
export function modelLabelFor(choices: Pick<AgentChoices, "models" | "modelLabels">, modelId: string): string {
  return choices.models.find((model) => model.value === modelId)?.label ?? choices.modelLabels[modelId] ?? prettifyModelId(modelId)
}

/**
 * Turns a raw provider id into something readable when no label is known, e.g. Bedrock's
 * "us.anthropic.claude-sonnet-4-5-20250929-v1:0" becomes "Claude Sonnet 4.5". Unrecognised ids are returned unchanged.
 */
export function prettifyModelId(modelId: string): string {
  const match = /(?:^|[./])(claude)-([a-z]+)-(\d+(?:-\d+)?)(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/i.exec(modelId)
  if (!match) return modelId
  const family = match[2].charAt(0).toUpperCase() + match[2].slice(1)
  return `Claude ${family} ${match[3].replace("-", ".")}`
}

/**
 * The model the chat would use if the user picked nothing: the selected agent's model, else the deployment default.
 * `agentSelection` is "" (follow the server's default agent), "builtin", or an agent id, exactly as the Agent selector holds it.
 *
 * For "" this assumes the server's resolved default agent (choices.defaultAgentId) is the one that will answer. The server
 * decides that again at send time (personal default, then workspace default), so if a default changes between the choices
 * lookup and the send, the Default label can name a model the turn does not use. Accepted: the label is a preview.
 */
export function defaultModelFor(choices: AgentChoices, agentSelection: string): string | null {
  if (agentSelection === "builtin") return choices.deploymentModel
  const agentId = agentSelection || choices.defaultAgentId
  const agent = agentId ? choices.agents.find((candidate) => candidate.id === agentId) : undefined
  return agent?.model ?? choices.deploymentModel
}

const HARNESS_BADGE_LABELS: Readonly<Record<AgentHarness, string>> = {
  claude: "Claude",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  "opencode-acp": "OpenCode",
}

/** Compact harness badge metadata derived from a message's model id (no DB column needed). */
export function harnessBadgeForModel(
  model: string | null | undefined,
  choices?: Pick<AgentChoices, "models" | "modelLabels">,
): { harness: AgentHarness; label: string; title: string } | null {
  const trimmed = model?.trim()
  if (!trimmed) return null
  const fromChoices = choices?.models.find((m) => m.value === trimmed)?.harness
  const harness = fromChoices ?? inferHarnessFromModel(trimmed) ?? (/(?:^|[./])claude-/i.test(trimmed) ? "claude" : null)
  if (!harness) return null
  const modelLabel = choices ? modelLabelFor(choices, trimmed) : prettifyModelId(trimmed)
  return {
    harness,
    label: HARNESS_BADGE_LABELS[harness],
    title: `${modelLabel} · ${AGENT_HARNESS_LABELS[harness]}`,
  }
}

/** Most recent assistant message's model id in a conversation, if any. */
export function lastConversationModel(messages: ReadonlyArray<{ role: string; model?: string | null }>): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m.role === "assistant" && typeof m.model === "string" && m.model.trim()) {
      return m.model.trim()
    }
  }
  return null
}

/**
 * State for the model picker. `model` is what to send (empty = no explicit pick, so the server applies the agent's own model,
 * else the deployment default); a remembered pick that is no longer offered (removed from COMPASS_CLOUD_AGENT_MODELS, or the
 * deployment moved to a provider that cannot honour a choice) is dropped and forgotten rather than sent.
 *
 * Inside an existing conversation, the picker follows the conversation's last-used assistant model (derived from
 * `agent_messages.model`, no extra DB column needed) until the user explicitly switches it for that conversation.
 * When an explicit model is active, `harness` carries the matching harness so model-picker switching cleanly overrides
 * an agent's configured harness.
 */
export function useModelPick(input: {
  userId: string
  workspaceId: string
  choices: AgentChoices
  agentSelection: string
  conversationId?: string | null
  conversationLastModel?: string | null
}) {
  const { userId, workspaceId, choices, agentSelection, conversationId = null, conversationLastModel = null } = input
  const key = modelPickStorageKey(userId, workspaceId)
  const convoKey = conversationId ? `${key}:${conversationId}` : null
  // Tagged with the storage key it belongs to: after a workspace (or user) change the old pick is not this workspace's.
  const [stored, setStored] = useState({ key, value: "" })
  const [convoPick, setConvoPick] = useState<{ key: string; value: string } | null>(null)
  const workspacePick = stored.key === key ? stored.value : ""
  const setWorkspacePick = useCallback((value: string) => setStored({ key, value }), [key])
  useEffect(() => setStored({ key, value: readStored(key) }), [key])

  const workspaceOffered = choices.models.some((model) => model.value === workspacePick)
  // Only judge a remembered pick once the choices have really loaded: before that, "nothing is offered" proves nothing.
  useEffect(() => {
    if (choices.loaded && workspacePick && !workspaceOffered) {
      setWorkspacePick("")
      writeStored(key, "")
    }
  }, [choices.loaded, workspacePick, workspaceOffered, key, setWorkspacePick])

  const defaultModel = defaultModelFor(choices, agentSelection)
  let pick: string
  if (convoKey) {
    if (convoPick?.key === convoKey) {
      pick = convoPick.value
    } else if (conversationLastModel) {
      pick =
        conversationLastModel !== defaultModel && choices.models.some((m) => m.value === conversationLastModel)
          ? conversationLastModel
          : ""
    } else {
      pick = workspacePick
    }
  } else {
    pick = workspacePick
  }

  const offered = choices.models.some((model) => model.value === pick)
  // Something to choose = at least one offered model other than what Default already gives.
  const visible = choices.models.some((model) => model.value !== defaultModel)
  // Nothing is sent until the choices have loaded (offered is false then): a stored pick is validated against what this
  // workspace offers first, rather than risking a 400 on a model that was removed. A send in that first moment simply uses Default.
  const model = visible && offered ? pick : ""
  const selectedChoice = model ? choices.models.find((m) => m.value === model) : undefined
  const harness: AgentHarness | null = model ? (selectedChoice?.harness ?? inferHarnessFromModel(model)) : null
  const select = useCallback(
    (next: string) => {
      if (convoKey) {
        setConvoPick({ key: convoKey, value: next })
      } else {
        setWorkspacePick(next)
        writeStored(key, next)
      }
    },
    [convoKey, key, setWorkspacePick],
  )
  return { visible, model, harness, select, defaultModel, defaultLabel: defaultModel ? modelLabelFor(choices, defaultModel) : "deployment default" }
}

/** The Model chip in the composer tray: "Default (<model>)" first, then every model this workspace offers. */
export function ModelPicker(props: {
  choices: AgentChoices
  value: string
  defaultLabel: string
  disabled?: boolean
  onChange: (value: string) => void
}) {
  const options: ChoiceOption[] = [
    { value: "", label: `Default (${props.defaultLabel})` },
    ...props.choices.models.map((model) => ({ value: model.value, label: model.label })),
  ]
  return <ChoiceChip kind="Model" icon={<Sparkles />} options={options} value={props.value} onChange={props.onChange} disabled={props.disabled} />
}
