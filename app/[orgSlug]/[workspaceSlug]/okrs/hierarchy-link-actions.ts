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

/**
 * Stops `objectiveId` supporting `expectedKeyResultId`, but only while it still does. An Unlink from a panel that went stale
 * (the objective was re-pointed to another Key Result, or already cleared) must not clear the other link: an already
 * cleared link is a no-op success, a different one is refused with a message that asks for a refresh.
 */
async function clearParentIfStill(orgSlug: string, workspaceSlug: string, objectiveId: string, expectedKeyResultId: string): Promise<HierarchyLinkResult> {
  return run(async () => {
    const { workspaceId } = await requireProductEntity("objective", objectiveId)
    const current = await getPrisma().objective.findFirst({ where: { id: objectiveId, workspaceId }, select: { parentKeyResultId: true } })
    if (!current || current.parentKeyResultId === null) return
    if (current.parentKeyResultId !== expectedKeyResultId) throw new Error("This link changed since the panel loaded. Refresh and try again.")
    await setObjectiveParentKR(objectiveId, null, orgSlug, workspaceSlug)
  })
}

/** Make `objectiveId` support `keyResultId`, or stop supporting it (only if it still supports exactly that Key Result). */
export async function setSupportingObjectiveLink(orgSlug: string, workspaceSlug: string, keyResultId: string, objectiveId: string, linked: boolean): Promise<HierarchyLinkResult> {
  if (!linked) return clearParentIfStill(orgSlug, workspaceSlug, objectiveId, keyResultId)
  return run(() => setObjectiveParentKR(objectiveId, keyResultId, orgSlug, workspaceSlug))
}

/**
 * Set the Key Result this Objective supports, or clear it (`keyResultId` null). Clearing requires `expectedKeyResultId` (the one
 * the panel showed) and only clears while the Objective still supports it.
 */
export async function setObjectiveParentLink(orgSlug: string, workspaceSlug: string, objectiveId: string, keyResultId: string | null, expectedKeyResultId?: string): Promise<HierarchyLinkResult> {
  if (keyResultId === null) {
    if (!expectedKeyResultId) return { ok: false, error: "Could not update the hierarchy." }
    return clearParentIfStill(orgSlug, workspaceSlug, objectiveId, expectedKeyResultId)
  }
  return run(() => setObjectiveParentKR(objectiveId, keyResultId, orgSlug, workspaceSlug))
}
