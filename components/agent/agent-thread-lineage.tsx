"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { CornerDownRightIcon, GitBranchIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import type { ThreadRef } from "@/lib/links/thread-links"

type Props = {
  conversationId: string
  workspaceId: string
  /** The workspace path prefix: /orgSlug/workspaceSlug */
  basePath: string
  /** Route segment to keep navigation on the current hub ("agent" or "conversations"). */
  routeSegment?: "agent" | "conversations"
  /** Changes when the chat finished a turn, so a spawn made during it shows without a reload. */
  refreshKey?: unknown
  compact?: boolean
}

type Loaded = { conversationId: string; parent: ThreadRef | null; children: ThreadRef[] }
const NOTHING_LOADED: Loaded | null = null

/** A run status as the strip shows it. Anything unknown reads as "No run" rather than guessing. */
export function threadStatusStyle(status: string | null): { label: string; dot: string; live: boolean } {
  switch (status) {
    case "QUEUED":
      return { label: "Queued", dot: "bg-status-info animate-pulse", live: true }
    case "RUNNING":
      return { label: "Running", dot: "bg-status-info animate-pulse", live: true }
    case "SUCCEEDED":
      return { label: "Done", dot: "bg-status-success", live: false }
    case "FAILED":
      return { label: "Failed", dot: "bg-status-danger", live: false }
    case "INTERRUPTED":
      return { label: "Stopped", dot: "bg-status-warning", live: false }
    case "CANCELED":
      return { label: "Canceled", dot: "bg-status-neutral", live: false }
    default:
      return { label: "No run", dot: "bg-status-neutral", live: false }
  }
}

const POLL_MS = 15_000

/** Reads one conversation lineage. Null on any failure (not found, offline, aborted), so the strip keeps what it shows. */
async function fetchLineage(conversationId: string, workspaceId: string, signal: AbortSignal): Promise<Loaded | null> {
  try {
    const res = await fetch(
      "/api/agent/conversations/" + encodeURIComponent(conversationId) + "/lineage?workspaceId=" + encodeURIComponent(workspaceId),
      { signal },
    )
    if (!res.ok) return null
    const body = await res.json()
    return { conversationId, parent: body.parent ?? null, children: Array.isArray(body.children) ? body.children : [] }
  } catch {
    return null
  }
}


/**
 * The lineage strip above a chat: "Spawned from ..." when another thread started this one, and the threads this one started with
 * their status. The server already limits both to threads the viewer may open. Renders nothing for a thread with no lineage, while
 * loading and on failure, so an ordinary chat shows no empty shell. Children that are still running refresh on a slow poll.
 */
export function AgentThreadLineage({ conversationId, workspaceId, basePath, routeSegment = "agent", refreshKey, compact }: Props) {
  // Tagged with the conversation it was loaded for, so switching chats never shows the previous chat threads.
  const [loaded, setLoaded] = useState(NOTHING_LOADED)
  const current = loaded && loaded.conversationId === conversationId ? loaded : null
  const polling = Boolean(current?.children.some((child) => threadStatusStyle(child.status).live))

  // Load when the chat changes or finishes a turn. Kept apart from the poll below so that a running child appearing
  // (which turns polling on) does not trigger a second request straight away.
  useEffect(() => {
    const controller = new AbortController()
    void fetchLineage(conversationId, workspaceId, controller.signal).then((next) => {
      if (next) setLoaded(next)
    })
    return () => controller.abort()
  }, [conversationId, workspaceId, refreshKey])

  useEffect(() => {
    if (!polling) return
    const controller = new AbortController()
    const timer = setInterval(() => {
      void fetchLineage(conversationId, workspaceId, controller.signal).then((next) => {
        if (next) setLoaded(next)
      })
    }, POLL_MS)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [conversationId, workspaceId, polling])

  if (!current || (!current.parent && current.children.length === 0)) return null
  const href = (id: string) => basePath + "/" + routeSegment + "?c=" + id

  return (
    <section aria-label="Thread lineage" data-testid="agent-thread-lineage" className={cn("flex flex-col gap-1.5 border-b border-default bg-surface-inset text-sm", compact ? "px-3 py-2" : "px-4 py-2.5")}>
      {current.parent && (
        <p className="flex min-w-0 items-center gap-1.5 text-text-secondary">
          <CornerDownRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-subtle" />
          <span className="shrink-0">Spawned from</span>
          <Link
            href={href(current.parent.id)}
            className="min-w-0 truncate rounded-sm font-medium text-text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {current.parent.title}
          </Link>
        </p>
      )}
      {current.children.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex shrink-0 items-center gap-1.5 text-text-secondary">
            <GitBranchIcon aria-hidden="true" className="size-3.5 text-text-subtle" />
            Spawned threads ({current.children.length})
          </span>
          <ul className="flex min-w-0 flex-wrap gap-1.5">
            {current.children.map((child) => {
              const style = threadStatusStyle(child.status)
              return (
                <li key={child.id} className="min-w-0">
                  <Link
                    href={href(child.id)}
                    className="flex max-w-60 items-center gap-1.5 rounded-md border border-default bg-surface-card px-2 py-1 text-xs text-text-primary transition-colors hover:bg-surface-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", style.dot)} />
                    <span className="min-w-0 truncate">{child.title}</span>
                    <span className="shrink-0 text-text-subtle">{style.label}</span>
                  </Link>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </section>
  )
}
