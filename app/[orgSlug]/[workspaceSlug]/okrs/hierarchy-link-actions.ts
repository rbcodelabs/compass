"use server"

/**
 * Candidate loaders and result-returning writes for the OKR hierarchy pickers on the Key Result panel (Supporting
 * Outcomes) and the Objective panel (Supports). The eligibility rules are the ones the OKR screens already use
 * (getEligibleSupportingObjectives / getEligibleParentKeyResults) and the write is the existing setObjectiveParentKR, so
 * every containment, cycle and cycle-of-ancestry check still applies. The workspace is derived from the authorized
 * entity, never taken from input.
 */

import getPrisma from "@/lib/db"
import { requireProductEntity } from "@/lib/product-action-auth"
import { getEligibleParentKeyResults, getEligibleSupportingObjectives } from "@/lib/okr-hierarchy"
import { setObjectiveParentKR } from "./actions"

export type HierarchyCandidate = { id: string; title: string; hint: string | null }
export type HierarchyLinkResult = { ok: true } | { ok: false; error: string }

/** Objectives that could support this Key Result: unlinked, in a shorter contained cycle (or cycle-less). */
export async function listSupportingObjectiveCandidates(keyResultId: string): Promise<HierarchyCandidate[]> {
  const { workspaceId } = await requireProductEntity("keyResult", keyResultId)
  const keyResult = await getPrisma().keyResult.findUnique({
    where: { id: keyResultId },
    select: { objectiveId: true, objective: { select: { cycleId: true } } },
  })
  if (!keyResult) return []
  const options = await getEligibleSupportingObjectives(workspaceId, keyResult.objective.cycleId)
  return options
    .filter((option) => option.id !== keyResult.objectiveId)
    .map((option) => ({ id: option.id, title: option.title, hint: option.cycleTitle || null }))
}

/** Key Results this Objective could support (the longer cycles that contain it, plus cycle-less ones), excluding its own. */
export async function listParentKeyResultCandidates(objectiveId: string): Promise<HierarchyCandidate[]> {
  const { workspaceId } = await requireProductEntity("objective", objectiveId)
  const objective = await getPrisma().objective.findUnique({ where: { id: objectiveId }, select: { cycleId: true } })
  if (!objective) return []
  const options = await getEligibleParentKeyResults(workspaceId, objective.cycleId, { excludeObjectiveId: objectiveId })
  return options.map((option) => ({
    id: option.id,
    title: option.title,
    hint: [option.objectiveTitle, option.cycleTitle].filter(Boolean).join(" · ") || null,
  }))
}

async function run(write: () => Promise<void>): Promise<HierarchyLinkResult> {
  try {
    await write()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not update the hierarchy." }
  }
}

/** Make `objectiveId` support `keyResultId`, or stop supporting it. */
export async function setSupportingObjectiveLink(orgSlug: string, workspaceSlug: string, keyResultId: string, objectiveId: string, linked: boolean): Promise<HierarchyLinkResult> {
  return run(() => setObjectiveParentKR(objectiveId, linked ? keyResultId : null, orgSlug, workspaceSlug))
}

/** Set or clear (`null`) the Key Result this Objective supports. */
export async function setObjectiveParentLink(orgSlug: string, workspaceSlug: string, objectiveId: string, keyResultId: string | null): Promise<HierarchyLinkResult> {
  return run(() => setObjectiveParentKR(objectiveId, keyResultId, orgSlug, workspaceSlug))
}
