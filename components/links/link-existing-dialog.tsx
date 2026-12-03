"use client"

import React from "react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Combobox, ComboboxContent, ComboboxTrigger, ComboboxValue } from "@/components/ui/combobox"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

/** At least 44px tall on a phone; the compact 28px size only from the sm breakpoint up. */
export const TOUCH = "max-sm:min-h-11"
export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

export type LinkCandidate = { id: string; title: string; /** Second line under the title, e.g. "Active · <id>". */ detail?: string | null }

/**
 * The "Link existing …" dialog: a labelled searchable select and a submit button. Purely presentational, so the
 * registry-driven LinkedEntitiesSection and the Key Result panel (which still writes through the legacy typed-link
 * actions) share one look and one set of accessibility behaviours. The caller owns the state and the writes.
 */
export function LinkExistingDialog({
  open,
  onOpenChange,
  idBase,
  noun,
  plural,
  candidates,
  selected,
  onSelectedChange,
  search,
  onSearchChange,
  searching,
  pending,
  error,
  onSubmit,
  help = "Search by name. Up to 50 matches are shown; records that are already linked or cannot take a new link are excluded.",
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Unique id for the field, so the label points at the trigger. */
  idBase: string
  noun: string
  plural: string
  candidates: LinkCandidate[]
  selected: string | null
  onSelectedChange: (id: string | null) => void
  search: string
  /** Called only for a user edit of the search box, never for the popup's own clear after a choice. */
  onSearchChange: (value: string) => void
  searching: boolean
  pending: boolean
  error: string | null
  onSubmit: (id: string) => void
  help?: string
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next) }}>
      <DialogContent>
        <form className="flex min-w-0 flex-col gap-4" onSubmit={(event) => { event.preventDefault(); if (selected) onSubmit(selected) }}>
          <DialogHeader><DialogTitle>Link existing {noun}</DialogTitle></DialogHeader>
          <Label htmlFor={idBase}>{capitalize(noun)}</Label>
          <Combobox items={candidates.map((item) => ({ value: item.id, label: `${item.title}${item.detail ? ` · ${item.detail}` : ""}`, render: <span className="block min-w-0 whitespace-normal break-words"><span className="block">{item.title}</span>{item.detail && <span className="block text-xs text-muted-foreground">{item.detail}</span>}</span> }))} value={selected} onValueChange={onSelectedChange} inputValue={search} onInputValueChange={(value, details) => {
            // Base UI emits input-clear when the popup unmounts after a choice.
            // Only a user edit should invalidate that choice and launch a search.
            if (details.reason === "input-change") onSearchChange(value)
          }} filter={null} disabled={pending}>
            <ComboboxTrigger id={idBase} className="w-full min-w-0"><ComboboxValue placeholder={`Select ${noun}…`} /></ComboboxTrigger>
            <ComboboxContent className="max-w-[calc(100vw-3rem)]" inputPlaceholder={`Search ${plural}…`} emptyMessage={searching ? "Searching…" : "No available matches."} />
          </Combobox>
          <p className="text-xs text-muted-foreground">{help}</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter><Button className={TOUCH} type="submit" size="sm" disabled={pending || !selected || searching}>{pending ? "Linking…" : `Link ${noun}`}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
