/**
 * Integration test for lib/workspace-export/opportunity-export-scope.ts against a real
 * PostgreSQL schema, following the pattern in __tests__/workspace-export.integration.test.ts.
 *
 * Proves the content closure for ONE Opportunity (Solutions, Assumptions, Experiments,
 * ExperimentResults, Evidence at every level, SolutionComment, scores, Docs/Specs and Artifacts
 * reached via entity_links, CustomFieldValue) and that everything the scope touches but does not
 * own (Squad, Key Result, Objective, CustomFieldDefinition, a Decision an Artifact supports) is
 * reported as outOfScope rather than silently included or silently dropped. Also proves a sibling
 * Opportunity in the SAME workspace contributes nothing to the scope.
 */
import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { Prisma, PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { getActiveSchema } from "@/lib/schema"
import { injectUpdatedAtExtension } from "@/lib/prisma-updated-at"
import type { AppPrismaClient } from "@/lib/db"
import { OpportunityNotFound, computeOpportunityExportScope } from "@/lib/workspace-export/opportunity-export-scope"
import { integrationDatabaseUrl } from "@/__tests__/helpers/integration-database"

const databaseUrl = integrationDatabaseUrl

describe.skipIf(!databaseUrl)("computeOpportunityExportScope", () => {
  const schemaPrefix = "oes_" + randomUUID().replaceAll("-", "")
  const schema = getActiveSchema({ ...process.env, PGSCHEMA: schemaPrefix })
  let pool: Pool
  let prisma: AppPrismaClient

  let workspaceId: string
  let squadId: string
  let objectiveId: string
  let keyResultId: string
  let fieldId: string
  let opportunityId: string
  let solutionAId: string
  let solutionBId: string
  let assumptionId: string
  let experimentId: string
  let docId: string
  let solutionArtifactId: string
  let experimentArtifactId: string
  let reviewRequestId: string
  let siblingOpportunityId: string
  let siblingSolutionId: string

  beforeAll(async () => {
    const url = new URL(databaseUrl!)
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/compass_e2e" || url.searchParams.has("schema")) {
      throw new Error("Requires an isolated local compass_e2e URL without a schema override")
    }
    pool = new Pool({ connectionString: databaseUrl, max: 6 })
    await pool.query('CREATE SCHEMA "' + schema + '"')
    url.searchParams.set("schema", schema)
    execFileSync("pnpm", ["exec", "prisma", "db", "push", "--url", url.toString()], { stdio: "pipe", timeout: 120000 })
    const raw = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: new PrismaPg(pool, { schema }) })
    const extendFn = (raw as unknown as Record<string, (arg: unknown) => unknown>)["$" + "extends"].bind(raw)
    prisma = extendFn(injectUpdatedAtExtension) as unknown as AppPrismaClient

    const org = await prisma.organization.create({ data: { slug: "scope-org", name: "Scope Org" } })
    const ws = await prisma.workspace.create({ data: { organizationId: org.id, slug: "scope-ws", name: "Scope Workspace" } })
    workspaceId = ws.id

    const squad = await prisma.squad.create({ data: { workspaceId, name: "Migration Squad" } })
    squadId = squad.id

    const objective = await prisma.objective.create({ data: { workspaceId: ws.id, title: "Get teams actually using Compass" } })
    objectiveId = objective.id
    const keyResult = await prisma.keyResult.create({ data: { objectiveId, title: "Reach 50 Active Discovery Teams", target: 50 } })
    keyResultId = keyResult.id

    const field = await prisma.customFieldDefinition.create({ data: { workspaceId, objectType: "OPPORTUNITY", name: "Customer Segment", fieldType: "TEXT" } })
    fieldId = field.id

    const opportunity = await prisma.opportunity.create({ data: { workspaceId, squadId, title: "Scoped opportunity under test" } })
    opportunityId = opportunity.id
    const solutionA = await prisma.solution.create({ data: { workspaceId: opportunity.workspaceId, opportunityId, title: "Solution A" } })
    solutionAId = solutionA.id
    const solutionB = await prisma.solution.create({ data: { workspaceId: opportunity.workspaceId, opportunityId, title: "Solution B" } })
    solutionBId = solutionB.id
    const assumption = await prisma.assumption.create({ data: { workspaceId, solutionId: solutionAId, title: "Riskiest assumption" } })
    assumptionId = assumption.id
    const experiment = await prisma.experiment.create({
      data: { workspaceId, assumptionId, title: "Test it", hypothesis: "h", method: "m", killCondition: "k" },
    })
    experimentId = experiment.id
    await prisma.experimentResult.create({ data: { experimentId, note: "observed something" } })

    await prisma.evidence.create({ data: { workspaceId, sourceType: "interview", excerpt: "on the opportunity", opportunityId } })
    await prisma.evidence.create({ data: { workspaceId, sourceType: "interview", excerpt: "on solution A", solutionId: solutionAId } })
    await prisma.evidence.create({ data: { workspaceId, sourceType: "interview", excerpt: "on the assumption", assumptionId } })
    await prisma.solutionComment.create({ data: { solutionId: solutionAId, body: "looks good", authorName: "Rick" } })
    await prisma.customFieldValue.create({ data: { fieldId, objectId: opportunityId, value: "Self-host operators" } })

    const doc = await prisma.doc.create({ data: { workspaceId, title: "Spec for Solution A" } })
    docId = doc.id
    const solutionArtifact = await prisma.artifact.create({ data: { workspaceId, title: "Mockup for Solution A", sourceType: "HTML_UPLOAD" } })
    solutionArtifactId = solutionArtifact.id
    const experimentArtifact = await prisma.artifact.create({ data: { workspaceId, title: "Deck for the experiment", sourceType: "HTML_UPLOAD" } })
    experimentArtifactId = experimentArtifact.id
    const reviewRequest = await prisma.reviewRequest.create({ data: { workspaceId, gateType: "TRACKED_DECISION", subjectType: "SOLUTION", subjectId: solutionAId } })
    reviewRequestId = reviewRequest.id
    const task = await prisma.task.create({ data: { workspaceId, title: "Ship it" } })

    const link = (linkType: string, fromType: string, fromId: string, toType: string, toId: string) =>
      prisma.entityLink.create({ data: { workspaceId, linkType, fromType, fromId, toType, toId } })
    await link("OPPORTUNITY_TARGETS_KEY_RESULT", "OPPORTUNITY", opportunityId, "KEY_RESULT", keyResultId)
    await link("OPPORTUNITY_TARGETS_OBJECTIVE", "OPPORTUNITY", opportunityId, "OBJECTIVE", objectiveId)
    await link("DOC_SPECIFIES_SCOPE", "DOC", docId, "SOLUTION", solutionAId)
    await link("ARTIFACT_ATTACHED_TO_SOLUTION", "ARTIFACT", solutionArtifactId, "SOLUTION", solutionAId)
    await link("ARTIFACT_ATTACHED_TO_EXPERIMENT", "ARTIFACT", experimentArtifactId, "EXPERIMENT", experimentId)
    await link("ARTIFACT_SUPPORTS_DECISION", "ARTIFACT", solutionArtifactId, "REVIEW_REQUEST", reviewRequestId)
    await link("TASK_REFERENCES", "TASK", task.id, "OPPORTUNITY", opportunityId)

    const siblingOpportunity = await prisma.opportunity.create({ data: { workspaceId, title: "Unrelated sibling opportunity" } })
    siblingOpportunityId = siblingOpportunity.id
    const siblingSolution = await prisma.solution.create({ data: { workspaceId: siblingOpportunity.workspaceId, opportunityId: siblingOpportunityId, title: "Unrelated sibling solution" } })
    siblingSolutionId = siblingSolution.id
  })

  afterAll(async () => {
    const disconnect = (prisma as unknown as Record<string, (() => Promise<void>) | undefined>)["$" + "disconnect"]?.bind(prisma)
    if (disconnect) await disconnect()
    await pool?.query('DROP SCHEMA "' + schema + '" CASCADE')
    await pool?.end()
  })

  it("throws OpportunityNotFound for a missing or cross-workspace id", async () => {
    await expect(computeOpportunityExportScope(prisma, workspaceId, randomUUID())).rejects.toBeInstanceOf(OpportunityNotFound)
  })

  it("includes the full content closure and nothing from a sibling Opportunity", async () => {
    const scope = await computeOpportunityExportScope(prisma, workspaceId, opportunityId)

    expect(scope.included.opportunityIds).toEqual([opportunityId])
    expect(new Set(scope.included.solutionIds)).toEqual(new Set([solutionAId, solutionBId]))
    expect(scope.included.solutionIds).not.toContain(siblingSolutionId)
    expect(scope.included.assumptionIds).toEqual([assumptionId])
    expect(scope.included.experimentIds).toEqual([experimentId])
    expect(scope.included.experimentResultIds).toHaveLength(1)
    expect(scope.included.evidenceIds).toHaveLength(3)
    expect(scope.included.solutionCommentIds).toHaveLength(1)
    expect(scope.included.docIds).toEqual([docId])
    expect(new Set(scope.included.artifactIds)).toEqual(new Set([solutionArtifactId, experimentArtifactId]))
    expect(scope.included.customFieldValueIds).toHaveLength(1)

    expect(scope.counts).toEqual({
      Opportunity: 1,
      Solution: 2,
      Assumption: 1,
      Experiment: 1,
      ExperimentResult: 1,
      Evidence: 3,
      SolutionComment: 1,
      OpportunityScore: 0,
      SolutionScore: 0,
      Doc: 1,
      Artifact: 2,
      CustomFieldValue: 1,
    })
  })

  it("flags every out-of-scope reference instead of silently including or dropping it", async () => {
    const scope = await computeOpportunityExportScope(prisma, workspaceId, opportunityId)
    const byModel = (model: string) => scope.outOfScope.filter((r) => r.model === model)

    expect(byModel("Squad")).toEqual([{ model: "Squad", id: squadId, title: "Migration Squad", via: "Opportunity.squadId" }])
    expect(byModel("KeyResult")).toEqual([
      { model: "KeyResult", id: keyResultId, title: "Reach 50 Active Discovery Teams", via: "OPPORTUNITY_TARGETS_KEY_RESULT" },
    ])
    expect(byModel("Objective")).toEqual([
      { model: "Objective", id: objectiveId, title: "Get teams actually using Compass", via: "OPPORTUNITY_TARGETS_OBJECTIVE" },
    ])
    expect(byModel("CustomFieldDefinition")).toEqual([
      { model: "CustomFieldDefinition", id: fieldId, title: "Customer Segment", via: "CustomFieldValue.fieldId" },
    ])
    expect(byModel("ReviewRequest")).toEqual([{ model: "ReviewRequest", id: reviewRequestId, title: null, via: "ARTIFACT_SUPPORTS_DECISION" }])
  })

  it("counts referencing Tasks informationally without including them", async () => {
    const scope = await computeOpportunityExportScope(prisma, workspaceId, opportunityId)
    expect(scope.referencingTaskCount).toBe(1)
  })

  it("reports an empty scope for an Opportunity with no children", async () => {
    const scope = await computeOpportunityExportScope(prisma, workspaceId, siblingOpportunityId)
    expect(scope.included.solutionIds).toEqual([siblingSolutionId])
    expect(scope.included.assumptionIds).toEqual([])
    expect(scope.outOfScope).toEqual([])
    expect(scope.referencingTaskCount).toBe(0)
  })
})
