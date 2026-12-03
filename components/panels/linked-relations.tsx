"use client"

import { useId, useRef, useState, useTransition, type ReactNode } from "react"
import { LinkIcon } from "lucide-react"
import { LinkExistingDialog } from "@/components/links/link-existing-dialog"
import { humanizeStatus } from "@/lib/spec-docs/labels"
import type { EntityPanelType } from "./panel-context"
import { RelationList, SectionActions, SectionIconButton } from "./panel-parts"

/** A candidate in the "Link existing" dialog; `hint` is the muted second line. */
export type LinkedRelationOption = { id: string; title: string; hint?: string | null }
/** A currently linked record; `status` (or an explicit `badge`) becomes the row badge, `meta` the muted second line. */
export type LinkedRelationItem = { id: string; title: string; status?: string | null; badge?: { label: string; className?: string }; meta?: ReactNode }

/**
 * The standard control for the records linked to another record: the panel's RelationList rows (click opens the
 * record's panel) with an icon Unlink on each, and a link icon in the section's title row that opens the shared
 * "Link existing" dialog. Render it inside a Section; `actions` adds more icons beside the link one (e.g. a create "+"). Use it
 * wherever a panel lists linked records so every panel looks and behaves the same. Writes are the caller's:
 * `onAdd` / `onRemove` return { ok, error }, and `onChanged` refreshes the parent. Candidates load when the dialog opens
 * and are filtered by title in the browser.
 */
export function LinkedRelations({
  type,
  testId,
  help,
  actions,
  children,
  linked,
  noun,
  plural,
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
  /** Extra icon buttons for the section's title row, before the link icon. */
  actions?: ReactNode
  /** Rendered under the rows (e.g. a progress bar). */
  children?: ReactNode
  linked: LinkedRelationItem[]
  noun: string
  plural: string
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
    <div className="flex flex-col gap-2" data-testid={testId ?? `linked-relations-${type}`}>
      <SectionActions>
        {actions}
        <SectionIconButton label={`Link existing ${noun}`} disabled={pending} onClick={() => handleOpenChange(true)}>
          <LinkIcon />
        </SectionIconButton>
      </SectionActions>
      <RelationList
        items={linked.map((item) => ({
          type,
          id: item.id,
          title: item.title,
          meta: item.meta,
          badge: item.badge ?? (item.status ? { label: humanizeStatus(item.status), className: "bg-surface-inset text-text-secondary" } : undefined),
        }))}
        removeDisabled={pending}
        onRemove={(item) => run(() => onRemove(item.id))}
      />
      {children}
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
