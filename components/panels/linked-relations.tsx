"use client"

import { useId, useRef, useState, useTransition, type ReactNode } from "react"
import { LinkIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { LinkExistingDialog } from "@/components/links/link-existing-dialog"
import { humanizeStatus } from "@/lib/spec-docs/labels"
import type { EntityPanelType } from "./panel-context"
import { RelationList } from "./panel-parts"

/** A candidate in the "Link existing" dialog; `hint` is the muted second line. */
export type LinkedRelationOption = { id: string; title: string; hint?: string | null }
/** A currently linked record; `status` becomes the row badge, `meta` the muted second line. */
export type LinkedRelationItem = { id: string; title: string; status?: string | null; meta?: ReactNode }

/**
 * The standard control for the records linked to another record: the panel's RelationList rows (click opens the
 * record's panel) with an Unlink button each, and a ghost "Link existing" button that opens the shared dialog. Use it
 * wherever a panel lists linked records so every panel looks and behaves the same. Writes are the caller's:
 * `onAdd` / `onRemove` return { ok, error }, and `onChanged` refreshes the parent. Candidates load when the dialog opens
 * and are filtered by title in the browser.
 */
export function LinkedRelations({
  type,
  testId,
  help,
  linked,
  noun,
  plural,
  empty,
  loadCandidates,
  onAdd,
  onRemove,
  onChanged,
}: {
  type: EntityPanelType
  /** Test id for the wrapper; defaults to `linked-relations-<type>`. */
  testId?: string
  /** Help text under the dialog's select. */
  help?: string
  linked: LinkedRelationItem[]
  noun: string
  plural: string
  empty: string
  loadCandidates: () => Promise<LinkedRelationOption[]>
  onAdd: (id: string) => Promise<{ ok: boolean; error?: string }>
  onRemove: (id: string) => Promise<{ ok: boolean; error?: string }>
  onChanged: () => void
}) {
  const idBase = useId()
  const [open, setOpen] = useState(false)
  const [candidates, setCandidates] = useState<LinkedRelationOption[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  /** Identifies the latest candidate load, so a slow earlier load cannot overwrite a newer one after close and reopen. */
  const loadSeq = useRef(0)

  const linkedIds = new Set(linked.map((l) => l.id))
  const needle = search.trim().toLowerCase()
  const shown = (candidates ?? [])
    .filter((c) => !linkedIds.has(c.id) && (!needle || c.title.toLowerCase().includes(needle)))
    .slice(0, 50)
    .map((c) => ({ id: c.id, title: c.title, detail: c.hint ?? null }))

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    loadSeq.current += 1
    if (!next) return
    const seq = loadSeq.current
    setError(null)
    setSelected(null)
    setSearch("")
    setCandidates(null)
    loadCandidates()
      .then((loaded) => { if (seq === loadSeq.current) setCandidates(loaded) })
      .catch(() => {
        if (seq !== loadSeq.current) return
        setCandidates([])
        setError(`Could not load ${plural}.`)
      })
  }

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) => {
    setError(null)
    startTransition(async () => {
      try {
        const result = await fn()
        if (!result.ok) {
          setError(result.error ?? "Something went wrong. Please try again.")
          return
        }
        setOpen(false)
        onChanged()
      } catch (e) {
        setError(e instanceof Error ? e.message : "Something went wrong. Please try again.")
      }
    })
  }

  return (
    <div className="flex flex-col gap-3" data-testid={testId ?? `linked-relations-${type}`}>
      <RelationList
        items={linked.map((item) => ({
          type,
          id: item.id,
          title: item.title,
          meta: item.meta,
          badge: item.status ? { label: humanizeStatus(item.status), className: "bg-surface-inset text-text-secondary" } : undefined,
        }))}
        empty={empty}
        removeDisabled={pending}
        onRemove={(item) => run(() => onRemove(item.id))}
      />
      <Button type="button" size="sm" variant="ghost" className="self-start max-sm:min-h-11" disabled={pending} aria-label={`Link existing ${noun}`} onClick={() => handleOpenChange(true)}>
        <LinkIcon className="size-3.5" />Link existing
      </Button>
      {error && !open && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <LinkExistingDialog
        open={open}
        onOpenChange={handleOpenChange}
        idBase={`kr-link-${type}-${idBase}`}
        noun={noun}
        plural={plural}
        candidates={shown}
        selected={selected}
        onSelectedChange={setSelected}
        search={search}
        onSearchChange={(value) => { setSearch(value); setSelected(null) }}
        searching={candidates === null}
        pending={pending}
        error={open ? error : null}
        onSubmit={(id) => run(() => onAdd(id))}
        help={help ?? "Search by name. Records that are already linked are excluded."}
      />
    </div>
  )
}
