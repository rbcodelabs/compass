"use server"

/**
 * Candidate loader for the "Add" pickers on the Key Result panel (Linked Opportunities / Linked Solutions).
 * The workspace is derived from the authorized Key Result, never taken from input. The writes themselves reuse
 * linkOpportunityToKeyResult (discovery/actions.ts) and the Solution <-> Key Result actions.
 */

import getPrisma from "@/lib/db"
import { requireProductEntity } from "@/lib/product-action-auth"
import { getOpportunityKeyResultPointers } from "@/lib/typed-links"

export type KeyResultLinkCandidates = {
  opportunities: Array<{ id: string; title: string; otherKeyResultTitle: string | null }>
  solutions: Array<{ id: string; title: string }>
}

export async function listKeyResultLinkCandidates(keyResultId: string): Promise<KeyResultLinkCandidates> {
  const { workspaceId } = await requireProductEntity("keyResult", keyResultId)
  const prisma = getPrisma()
  const [opportunityRows, solutions]: [Array<{ id: string; title: string }>, Array<{ id: string; title: string }>] = await Promise.all([
    prisma.opportunity.findMany({
      where: { workspaceId, status: { not: "ARCHIVED" } },
      select: { id: true, title: true },
      orderBy: { updatedAt: "desc" },
      take: 500,
    }),
    prisma.solution.findMany({
      where: { workspaceId, status: { not: "KILLED" } },
      select: { id: true, title: true },
      orderBy: { updatedAt: "desc" },
      take: 500,
    }),
  ])
  // The Key Result an Opportunity sits under is the OPPORTUNITY_TARGETS_KEY_RESULT entity link, not a column.
  const pointers = await getOpportunityKeyResultPointers(prisma, workspaceId, opportunityRows)
  const otherKeyResultIds = [...new Set([...pointers.values()].filter((id): id is string => !!id && id !== keyResultId))]
  const otherKeyResults = otherKeyResultIds.length
    ? await prisma.keyResult.findMany({ where: { id: { in: otherKeyResultIds } }, select: { id: true, title: true } })
    : []
  const titleById = new Map(otherKeyResults.map((kr) => [kr.id, kr.title]))
  return {
    opportunities: opportunityRows
      .filter((o) => pointers.get(o.id) !== keyResultId)
      .map((o) => {
        const other = pointers.get(o.id)
        return { id: o.id, title: o.title, otherKeyResultTitle: other ? (titleById.get(other) ?? null) : null }
      }),
    solutions,
  }
}
