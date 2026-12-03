"use client"

import { useState } from "react"
import Link from "next/link"
import { ChevronDown, Link2 } from "lucide-react"
import { entityPath } from "@/lib/entity-links"
import { useLabels } from "@/components/thinking-model/thinking-model-provider"
import { EntityCard } from "@/components/patterns/entity-card"
import { Badge } from "@/components/ui/badge"
import type { ConversationObjectLink } from "@/lib/links/conversation-links"

const URL_TYPE = { OPPORTUNITY: "opportunity", SOLUTION: "solution", TASK: "task" } as const
/** Rows shown before the rest collapse behind "Show all", so a busy conversation never fills the chat. */
const COLLAPSED_COUNT = 3

/**
 * The chat's "Linked objects" section: the Opportunities, Solutions and Tasks this conversation created or touched, as compact standard
 * EntityCards that open the object. Comes from the server (the conversation's entity links), so it survives a reload and reaches
 * participants. Collapsed to a few rows by default. Renders nothing when there are none.
 */
export function LinkedObjectsCard({ items, orgSlug, workspaceSlug }: { items: ConversationObjectLink[]; orgSlug: string; workspaceSlug: string }) {
  const labels = useLabels()
  const [expanded, setExpanded] = useState(false)
  if (items.length === 0) return null
  const typeLabel = { OPPORTUNITY: labels.opportunity.singular, SOLUTION: labels.solution.singular, TASK: "Task" } as const
  const hidden = Math.max(items.length - COLLAPSED_COUNT, 0)
  const visible = expanded ? items : items.slice(0, COLLAPSED_COUNT)
  return (
    <section aria-label="Linked objects" data-testid="linked-objects" className="flex flex-col gap-2">
      <header className="flex items-center gap-1.5 text-xs font-medium text-text-secondary">
        <Link2 className="size-3.5" aria-hidden="true" />
        Linked objects
        <span className="ml-auto font-normal text-text-subtle tabular-nums">{items.length}</span>
      </header>
      <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
        {visible.map((item) => (
          <li key={item.linkId} data-testid="linked-object">
            <Link href={entityPath({ orgSlug, workspaceSlug, type: URL_TYPE[item.entityType], id: item.entityId })} className="block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <EntityCard
                interactive
                className="p-2.5"
                eyebrow={typeLabel[item.entityType]}
                title={<span className="line-clamp-2 break-words">{item.title}</span>}
                status={<Badge variant="secondary">{item.kind === "CREATED" ? "Created" : "Mentioned"}</Badge>}
              />
            </Link>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <button type="button" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded} className="flex items-center gap-1 self-start text-xs text-text-subtle hover:text-text-primary">
          <ChevronDown className={"size-3.5 transition-transform " + (expanded ? "rotate-180" : "")} aria-hidden="true" />
          {expanded ? "Show less" : "Show all " + items.length}
        </button>
      )}
    </section>
  )
}
