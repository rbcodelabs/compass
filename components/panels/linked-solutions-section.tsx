"use client"

import { Section } from "./panel-parts"
import { LinkedRelations } from "./linked-relations"
import { useLabels } from "@/components/thinking-model/thinking-model-provider"
import { linkSolutionToKeyResultAction, unlinkSolutionFromKeyResultAction } from "@/app/[orgSlug]/[workspaceSlug]/discovery/solution-link-actions"
import { listKeyResultLinkCandidates } from "@/app/[orgSlug]/[workspaceSlug]/discovery/key-result-link-actions"

/**
 * The "Linked solutions" section on the Key Result panel (Phase 4B): lists the linked solutions (each row opens that
 * solution's panel) and lets you add or unlink them from this end. The caller shows it only for presets that offer
 * the Solution <-> Key Result link. Every name comes from useLabels().
 */
export function LinkedSolutionsSection({
  keyResultId,
  solutions,
  onChanged,
}: {
  keyResultId: string
  solutions: Array<{ id: string; title: string }>
  onChanged: () => void
}) {
  const labels = useLabels()
  return (
    <Section label={`Linked ${labels.solution.plural}`} count={solutions.length}>
      <div data-testid="linked-solutions" className="flex flex-col gap-2">
        <LinkedRelations
          type="solution"
          linked={solutions}
          noun={labels.solution.lower}
          plural={labels.solution.lowerPlural}
          empty={`No ${labels.solution.lowerPlural} linked.`}
          loadCandidates={async () => (await listKeyResultLinkCandidates(keyResultId)).solutions}
          onAdd={(id) => linkSolutionToKeyResultAction(id, keyResultId)}
          onRemove={(id) => unlinkSolutionFromKeyResultAction(id, keyResultId)}
          onChanged={onChanged}
        />
      </div>
    </Section>
  )
}
