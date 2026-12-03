/**
 * Scoped export, phase 1: compute what a SINGLE Opportunity's export would contain, without writing
 * a bundle yet. See the OST for OPP-92 (Teams migrating between Compass orgs or self-host instances
 * cannot move a bounded slice of a workspace) -- this backs the Choose what to export / Included
 * in this export screen of the proposed experience (Artifact linked to SOL Scoped export/import
 * bundle and SOL Staged dry-run import with conflict resolution UI).
 *
 * v1 scope: Opportunity only as a root (Objective / Roadmap item / Solution roots are future work).
 * Included content walks the real parent chain used elsewhere in the app, not the workspace-wide
 * PARENT map in lib/workspace-export/scope.ts, which selects by workspaceId directly and has no
 * notion of just this Opportunity: Opportunity to Solution to Assumption to Experiment to
 * ExperimentResult, Evidence at every level, SolutionComment, Opportunity/SolutionScore, plus
 * Docs/Specs and Artifacts reached through entity_links (DOC_SPECIFIES_SCOPE,
 * ARTIFACT_ATTACHED_TO_SOLUTION, ARTIFACT_ATTACHED_TO_EXPERIMENT), and CustomFieldValue rows on any
 * included object.
 *
 * Anything the scope touches but does not own outright (Squad, Key Result, Objective, the
 * CustomFieldDefinition a value belongs to, a Decision an Artifact supports) is reported as
 * outOfScope, never silently dropped or silently included -- that distinction is the whole point of
 * a scoped export versus the existing whole-workspace one (lib/workspace-export/export.ts).
 *
 * This module does not write a bundle, copy blobs, or touch import. Those are later phases of the
 * same Solution's plan (see add_solution_plan on SOL Scoped export/import bundle).
 */
import type { AppPrismaClient } from "@/lib/db"

/** The delegates this module reads. A plain Prisma client and a transaction callback's tx
 * are both structurally assignable here -- callers pick whichever consistency they need. */
export type OpportunityScopeClient = Pick<
  AppPrismaClient,
  | "opportunity"
  | "solution"
  | "assumption"
  | "experiment"
  | "experimentResult"
  | "evidence"
  | "solutionComment"
  | "opportunityScore"
  | "solutionScore"
  | "customFieldValue"
  | "customFieldDefinition"
  | "entityLink"
  | "squad"
  | "keyResult"
  | "objective"
  | "doc"
  | "artifact"
>

export class OpportunityNotFound extends Error {}

export type IncludedIds = {
  opportunityIds: string[]
  solutionIds: string[]
  assumptionIds: string[]
  experimentIds: string[]
  experimentResultIds: string[]
  evidenceIds: string[]
  solutionCommentIds: string[]
  opportunityScoreIds: string[]
  solutionScoreIds: string[]
  docIds: string[]
  artifactIds: string[]
  customFieldValueIds: string[]
}

export const SCOPED_MODELS = [
  "Opportunity",
  "Solution",
  "Assumption",
  "Experiment",
  "ExperimentResult",
  "Evidence",
  "SolutionComment",
  "OpportunityScore",
  "SolutionScore",
  "Doc",
  "Artifact",
  "CustomFieldValue",
] as const
export type ScopedModel = (typeof SCOPED_MODELS)[number]

/** One thing the scope references but does not include, so import-side conflict resolution has
 * something concrete to show per reference instead of a blanket warning. */
export type OutOfScopeReference = {
  model: "Squad" | "KeyResult" | "Objective" | "CustomFieldDefinition" | "ReviewRequest"
  id: string
  title: string | null
  /** Where the reference was found, e.g. Opportunity.squadId or the entity_links linkType. */
  via: string
}

export type OpportunityExportScope = {
  opportunityId: string
  workspaceId: string
  included: IncludedIds
  counts: Partial<Record<ScopedModel, number>>
  outOfScope: OutOfScopeReference[]
  /** Tasks in the source workspace that reference an included entity. Informational only: Task is not
   * part of this export's content in v1, so these never move with the bundle and are never "resolved" --
   * they are just named so an exporter is not surprised later that a Task got left behind. */
  referencingTaskCount: number
  warnings: string[]
}

const DOC_SPECIFIES_SCOPE = "DOC_SPECIFIES_SCOPE"
const ARTIFACT_ATTACHED_TO_SOLUTION = "ARTIFACT_ATTACHED_TO_SOLUTION"
const ARTIFACT_ATTACHED_TO_EXPERIMENT = "ARTIFACT_ATTACHED_TO_EXPERIMENT"
const ARTIFACT_SUPPORTS_DECISION = "ARTIFACT_SUPPORTS_DECISION"
const OPPORTUNITY_TARGETS_KEY_RESULT = "OPPORTUNITY_TARGETS_KEY_RESULT"
const OPPORTUNITY_TARGETS_OBJECTIVE = "OPPORTUNITY_TARGETS_OBJECTIVE"
const SOLUTION_TARGETS_KEY_RESULT = "SOLUTION_TARGETS_KEY_RESULT"
const TASK_REFERENCES = "TASK_REFERENCES"

function dedupe(ids: string[]): string[] {
  return [...new Set(ids)]
}

/** Computes the content closure and the out-of-scope references for exporting one Opportunity. */
export async function computeOpportunityExportScope(
  client: OpportunityScopeClient,
  workspaceId: string,
  opportunityId: string,
): Promise<OpportunityExportScope> {
  const opportunity = await client.opportunity.findFirst({ where: { id: opportunityId, workspaceId } })
  if (!opportunity) throw new OpportunityNotFound("Opportunity not found in this workspace: " + opportunityId)

  const solutions = await client.solution.findMany({ where: { opportunityId } })
  const solutionIds = solutions.map((s) => s.id)

  const assumptions = solutionIds.length
    ? await client.assumption.findMany({ where: { solutionId: { in: solutionIds } } })
    : []
  const assumptionIds = assumptions.map((a) => a.id)

  const experiments = assumptionIds.length
    ? await client.experiment.findMany({ where: { assumptionId: { in: assumptionIds } } })
    : []
  const experimentIds = experiments.map((e) => e.id)

  const experimentResults = experimentIds.length
    ? await client.experimentResult.findMany({ where: { experimentId: { in: experimentIds } } })
    : []

  const evidenceOr: Record<string, unknown>[] = [{ opportunityId }]
  if (solutionIds.length) evidenceOr.push({ solutionId: { in: solutionIds } })
  if (assumptionIds.length) evidenceOr.push({ assumptionId: { in: assumptionIds } })
  const evidence = await client.evidence.findMany({ where: { OR: evidenceOr } })

  const solutionComments = solutionIds.length
    ? await client.solutionComment.findMany({ where: { solutionId: { in: solutionIds } } })
    : []

  const opportunityScore = await client.opportunityScore.findFirst({ where: { opportunityId } })
  const solutionScores = solutionIds.length
    ? await client.solutionScore.findMany({ where: { solutionId: { in: solutionIds } } })
    : []

  // Docs/Specs scoped to the Opportunity itself or to any included Solution.
  const docScopeTargets = [opportunityId, ...solutionIds]
  const docLinks = await client.entityLink.findMany({
    where: { linkType: DOC_SPECIFIES_SCOPE, toId: { in: docScopeTargets } },
  })
  const docIds = dedupe(docLinks.map((l) => l.fromId))

  // Artifacts attached to any included Solution or Experiment.
  const artifactLinkWheres: Record<string, unknown>[] = []
  if (solutionIds.length) artifactLinkWheres.push({ linkType: ARTIFACT_ATTACHED_TO_SOLUTION, toId: { in: solutionIds } })
  if (experimentIds.length) artifactLinkWheres.push({ linkType: ARTIFACT_ATTACHED_TO_EXPERIMENT, toId: { in: experimentIds } })
  const artifactLinks = artifactLinkWheres.length
    ? await client.entityLink.findMany({ where: { OR: artifactLinkWheres } })
    : []
  const artifactIds = dedupe(artifactLinks.map((l) => l.fromId))

  // Custom field values live on Opportunity, Solution and Experiment in this schema (not Assumption).
  const customFieldTargets = [opportunityId, ...solutionIds, ...experimentIds]
  const customFieldValues = await client.customFieldValue.findMany({ where: { objectId: { in: customFieldTargets } } })

  const outOfScope: OutOfScopeReference[] = []
  const warnings: string[] = []

  // Squad: a direct column on Opportunity, not an entity_links row.
  if (opportunity.squadId) {
    const squad = await client.squad.findFirst({ where: { id: opportunity.squadId } })
    outOfScope.push({ model: "Squad", id: opportunity.squadId, title: squad ? squad.name : null, via: "Opportunity.squadId" })
  }

  // Key Results / Objectives the Opportunity or an included Solution targets.
  const krLinkWheres: Record<string, unknown>[] = [{ linkType: OPPORTUNITY_TARGETS_KEY_RESULT, fromId: opportunityId }]
  if (solutionIds.length) krLinkWheres.push({ linkType: SOLUTION_TARGETS_KEY_RESULT, fromId: { in: solutionIds } })
  const krLinks = await client.entityLink.findMany({ where: { OR: krLinkWheres } })
  const objectiveLinks = await client.entityLink.findMany({ where: { linkType: OPPORTUNITY_TARGETS_OBJECTIVE, fromId: opportunityId } })

  const krIds = dedupe(krLinks.map((l) => l.toId))
  const objectiveIds = dedupe(objectiveLinks.map((l) => l.toId))
  const keyResults = krIds.length ? await client.keyResult.findMany({ where: { id: { in: krIds } } }) : []
  const objectives = objectiveIds.length ? await client.objective.findMany({ where: { id: { in: objectiveIds } } }) : []
  const krTitles = new Map(keyResults.map((k) => [k.id, k.title]))
  const objectiveTitles = new Map(objectives.map((o) => [o.id, o.title]))
  for (const link of krLinks) outOfScope.push({ model: "KeyResult", id: link.toId, title: krTitles.get(link.toId) ?? null, via: link.linkType })
  for (const link of objectiveLinks) outOfScope.push({ model: "Objective", id: link.toId, title: objectiveTitles.get(link.toId) ?? null, via: link.linkType })

  // The field definition behind every included custom field value.
  const fieldIds = dedupe(customFieldValues.map((v) => v.fieldId))
  if (fieldIds.length) {
    const fields = await client.customFieldDefinition.findMany({ where: { id: { in: fieldIds } } })
    const fieldNames = new Map(fields.map((f) => [f.id, f.name]))
    for (const id of fieldIds) outOfScope.push({ model: "CustomFieldDefinition", id, title: fieldNames.get(id) ?? null, via: "CustomFieldValue.fieldId" })
  }

  // Decisions an included Artifact supports. Informational: the Decision row is never included.
  if (artifactIds.length) {
    const decisionLinks = await client.entityLink.findMany({ where: { linkType: ARTIFACT_SUPPORTS_DECISION, fromId: { in: artifactIds } } })
    for (const id of dedupe(decisionLinks.map((l) => l.toId))) {
      outOfScope.push({ model: "ReviewRequest", id, title: null, via: ARTIFACT_SUPPORTS_DECISION })
    }
  }

  // Tasks that reference any included entity. Counted, not resolved: Task is not included content in v1, so these never move with the bundle.
  const taskReferenceTargets = [opportunityId, ...solutionIds, ...experimentIds, ...docIds]
  const referencingTaskCount = taskReferenceTargets.length
    ? await client.entityLink.count({ where: { linkType: TASK_REFERENCES, toId: { in: taskReferenceTargets } } })
    : 0

  const included: IncludedIds = {
    opportunityIds: [opportunityId],
    solutionIds,
    assumptionIds,
    experimentIds,
    experimentResultIds: experimentResults.map((r) => r.id),
    evidenceIds: evidence.map((e) => e.id),
    solutionCommentIds: solutionComments.map((c) => c.id),
    opportunityScoreIds: opportunityScore ? [opportunityScore.id] : [],
    solutionScoreIds: solutionScores.map((s) => s.id),
    docIds,
    artifactIds,
    customFieldValueIds: customFieldValues.map((v) => v.id),
  }

  const counts: Partial<Record<ScopedModel, number>> = {
    Opportunity: 1,
    Solution: solutionIds.length,
    Assumption: assumptionIds.length,
    Experiment: experimentIds.length,
    ExperimentResult: experimentResults.length,
    Evidence: evidence.length,
    SolutionComment: solutionComments.length,
    OpportunityScore: included.opportunityScoreIds.length,
    SolutionScore: solutionScores.length,
    Doc: docIds.length,
    Artifact: artifactIds.length,
    CustomFieldValue: customFieldValues.length,
  }

  return { opportunityId, workspaceId, included, counts, outOfScope, referencingTaskCount, warnings }
}
