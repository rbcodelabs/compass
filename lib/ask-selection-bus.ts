// A tiny hand-off so UI that cannot be seen by the workspace palette's own selection
// pill (an artifact preview runs in a sandboxed iframe, whose selection the parent page
// cannot read) can still start "Ask Compass about this". The palette registers while
// asking is available; callers check `canAskAboutSelection()` before offering the action.

import type { SelectionContext } from "@/lib/selection-context"

type AskHandler = (text: string, context: SelectionContext | null) => void

let handler: AskHandler | null = null

/** Registers the palette's open-with-selection handler; returns the unregister function. */
export function registerAskHandler(next: AskHandler): () => void {
  handler = next
  return () => {
    if (handler === next) handler = null
  }
}

export function canAskAboutSelection(): boolean {
  return handler !== null
}

/** Opens the Ask palette on `text`. Returns false when no palette is listening. */
export function askAboutSelection(text: string, context: SelectionContext | null): boolean {
  if (!handler) return false
  handler(text, context)
  return true
}
