"use client"

import { useLabels } from "@/components/thinking-model/thinking-model-provider"
import {
  linkOpportunityToObjectiveAction,
  unlinkOpportunityFromObjectiveAction,
} from "@/app/[orgSlug]/[workspaceSlug]/discovery/objective-link-actions"
import { LinkedRelations } from "@/components/panels/linked-relations"
import { Section } from "@/components/panels/panel-parts"

type Result = { ok: boolean; error?: string }

export type DrivingKeyResult = {
  id: string
  title: string
  objective: { title: string }
  current?: number
  target?: number
  unit?: string | null
}
export type AvailableKeyResult = { id: string; title: string; objectiveTitle: string }
export type AvailableObjective = { id: string; title: string; cycleTitle?: string | null }

/**
 * An Opportunity's driving Key Result, as the standard linked-records control (one row, Unlink, "Link existing"
 * dialog) with its progress bar underneath. Linking another replaces the current one. `setKeyResult` does the write
 * (the caller knows whether it patches in place or posts an action); this component only presents it.
 */
export function OpportunityDrivingKeyResult({
  linkedKeyResult,
  availableKeyResults,
  setKeyResult,
  onChanged,
}: {
  linkedKeyResult: DrivingKeyResult | null
  availableKeyResults: AvailableKeyResult[]
  setKeyResult: (keyResultId: string | null) => Promise<Result>
  onChanged: () => void
}) {
  const labels = useLabels()
  const kr = linkedKeyResult
  const hasProgress = kr?.current !== undefined && kr.target !== undefined
  return (
    <Section label={`Driving ${labels.keyResult.singular}`} testId="opportunity-driving-kr">
      <div className="flex flex-col gap-2">
        <LinkedRelations
          type="keyResult"
          testId="opportunity-driving-kr-links"
          linked={kr ? [{ id: kr.id, title: kr.title, meta: <span>{kr.objective.title}</span> }] : []}
          noun={labels.keyResult.lower}
          plural={labels.keyResult.lowerPlural}
          help={`Search by name. Linking replaces the current ${labels.keyResult.lower}.`}
          loadCandidates={async () => availableKeyResults.map((k) => ({ id: k.id, title: k.title, hint: k.objectiveTitle }))}
          onAdd={(id) => setKeyResult(id)}
          onRemove={() => setKeyResult(null)}
          onChanged={onChanged}
        />
        {kr && hasProgress && (
          <div className="flex w-full items-center gap-2">
            {kr.target! > 0 && (
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                <div className="h-full bg-primary" style={{ width: `${Math.max(0, Math.min(100, ((kr.current ?? 0) / kr.target!) * 100))}%` }} />
              </div>
            )}
            <span className="shrink-0 text-xs tabular-nums text-text-subtle">
              {kr.current}/{kr.target}
              {kr.unit ? ` ${kr.unit}` : ""}
            </span>
          </div>
        )}
      </div>
    </Section>
  )
}

/**
 * An Opportunity's linked Objectives (Phase 3C; only presets that make this link primary render it), as the standard
 * linked-records control. A link derived from the opportunity's driving Key Result cannot be removed here: the action
 * says so, and that message is shown instead of unlinking.
 */
export function OpportunityObjectives({
  opportunityId,
  linked,
  available,
  onChanged,
}: {
  opportunityId: string
  linked: Array<{ id: string; title: string }>
  available: AvailableObjective[]
  onChanged: () => void
}) {
  const labels = useLabels()
  const guard = async (run: () => Promise<{ ok: true; stillLinkedViaKeyResult?: boolean } | { ok: false; error: string }>, unlinking: boolean): Promise<Result> => {
    try {
      const result = await run()
      if (!result.ok) return { ok: false, error: result.error }
      if (unlinking && result.stillLinkedViaKeyResult) {
        return { ok: false, error: `Still linked through its driving ${labels.keyResult.lower}. Change the ${labels.keyResult.lower} to remove it.` }
      }
      return { ok: true }
    } catch {
      return { ok: false, error: `Could not update ${labels.objective.lowerPlural}.` }
    }
  }
  return (
    <Section label={labels.objective.plural} count={linked.length} testId="opportunity-objective-picker">
      <LinkedRelations
        type="objective"
        testId="opportunity-objectives-relations"
        linked={linked}
        noun={labels.objective.lower}
        plural={labels.objective.lowerPlural}
        loadCandidates={async () => available.map((o) => ({ id: o.id, title: o.title, hint: o.cycleTitle ?? null }))}
        onAdd={(id) => guard(() => linkOpportunityToObjectiveAction(opportunityId, id), false)}
        onRemove={(id) => guard(() => unlinkOpportunityFromObjectiveAction(opportunityId, id), true)}
        onChanged={onChanged}
      />
    </Section>
  )
}
