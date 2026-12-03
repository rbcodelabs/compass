"use server"

/**
 * Candidate loader for the Feedback panel's "Linked opportunity" picker. The workspace is derived from the signed-in
 * member's slug pair; the write is the existing linkFeedbackToOpportunity, which re-checks the opportunity's workspace.
 */

import getPrisma from "@/lib/db"
import { requireProductWorkspaceBySlug } from "@/lib/product-action-auth"

export async function listFeedbackOpportunityCandidates(orgSlug: string, workspaceSlug: string): Promise<Array<{ id: string; title: string; hint: string | null }>> {
  const workspaceId = await requireProductWorkspaceBySlug(orgSlug, workspaceSlug)
  const opportunities = await getPrisma().opportunity.findMany({
    where: { workspaceId, status: { not: "ARCHIVED" } },
    select: { id: true, title: true },
    orderBy: { updatedAt: "desc" },
    take: 500,
  })
  return opportunities.map((o) => ({ id: o.id, title: o.title, hint: null }))
}
