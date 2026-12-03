/**
 * Ordering for the chat list when some threads were started by others (start_agent_thread). A child sits directly under its
 * parent, indented, when both are in the same list; a child whose parent is elsewhere (another status group, archived, or not
 * visible to this person) stays where it is, so nothing is ever hidden by nesting. Pure and bounded.
 */

/** Deepest indent shown in the chat list (visual cap; spawn depth itself is bounded by lib/agent-thread-spawn-config.ts). */
export const MAX_LIST_INDENT = 2

type Nestable = { id: string; parentId?: string | null }

export function nestSpawnedThreads<T extends Nestable> (items: readonly T[]): (T & { depth: number })[] {
  const present: Record<string, true> = {}
  for (const item of items) present[item.id] = true
  const childrenOf: Record<string, T[]> = {}
  const roots: T[] = []
  for (const item of items) {
    if (item.parentId && present[item.parentId] && item.parentId !== item.id) {
      if (!childrenOf[item.parentId]) childrenOf[item.parentId] = []
      childrenOf[item.parentId].push(item)
    } else {
      roots.push(item)
    }
  }
  const out: (T & { depth: number })[] = []
  const placed: Record<string, true> = {}
  const place = (item: T, depth: number) => {
    if (placed[item.id]) return
    placed[item.id] = true
    out.push({ ...item, depth: Math.min(depth, MAX_LIST_INDENT) })
    for (const child of childrenOf[item.id] ?? []) place(child, depth + 1)
  }
  for (const root of roots) place(root, 0)
  // A corrupt cycle has no root; keep those rows visible rather than dropping them.
  for (const item of items) place(item, 0)
  return out
}
