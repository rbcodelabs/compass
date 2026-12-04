"use client"

// Live preview of the app the agent started in this conversation's sandbox. A button on the thread opens a docked pane with the running
// app in an iframe on the preview host (a different origin from Compass). The pane only exists when the deployment has the feature on AND
// the conversation's sandbox can expose a port; otherwise this renders only its children, and nothing else, at all.
//
// The iframe is untrusted content on another origin. It is sandboxed without top navigation and without access to the clipboard, camera or
// other powerful features; it does not (and cannot) isolate anything that the preview host's cookie scope would allow, see lib/preview-domain.ts.

import { useCallback, useEffect, useRef, useState } from "react"
import { ExternalLink, Loader2, MonitorPlay, RefreshCw, X } from "lucide-react"

import { Button } from "@/components/ui/button"

type PreviewInfo = { enabled: boolean; sandbox: { class: "developer" | "standard"; running: boolean } | null; ports: number[] }
type PreviewLink = { url: string; expiresAt: number }

const REFRESH_MS = 8_000
/** A link this close to expiry is re-minted on reload instead of reloading a dead one. */
const REMINT_BEFORE_MS = 5 * 60_000

// `children` is the thread column the pane docks beside. It is passed through (rather than rendered as a sibling) so the thread keeps one
// position in the element tree whether the pane is open or not: a remount would reset scroll position and composer focus.
const THREAD_CLASS = "flex min-h-0 min-w-0 flex-1 flex-col"

export function LivePreviewPanel({
  conversationId,
  workspaceId,
  busy,
  compact = false,
  openFullScreen,
  initialOpen = false,
  children,
}: {
  conversationId: string | null
  workspaceId: string
  busy: boolean
  /** Too narrow for a docked pane (the side rail): the button takes the user to the full-screen agent instead. */
  compact?: boolean
  /** Rail only: take the user to the full-screen agent with the preview pane open. */
  openFullScreen?: () => void
  /** Open the docked pane as soon as there is something to preview (the `?preview=1` deep link). */
  initialOpen?: boolean
  children?: React.ReactNode
}) {
  const [info, setInfo] = useState<PreviewInfo | null>(null)
  const [open, setOpen] = useState(initialOpen)
  const [port, setPort] = useState<number | null>(null)
  const [link, setLink] = useState<PreviewLink | null>(null)
  const [frameKey, setFrameKey] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [minting, setMinting] = useState(false)
  // A different conversation starts from a clean preview. Done here, in render, rather than by keying the component: the thread is this
  // component's child, and a key would rebuild the whole chat whenever the conversation changes (including when a new one is created mid-turn).
  const [forConversation, setForConversation] = useState(conversationId)
  if (forConversation !== conversationId) {
    setForConversation(conversationId)
    setInfo(null)
    setOpen(false)
    setPort(null)
    setLink(null)
    setError(null)
  }
  const base = conversationId ? `/api/agent/conversations/${conversationId}/preview?workspaceId=${encodeURIComponent(workspaceId)}` : null
  // Track the active request base so stale GET/POST responses from a previous conversation never overwrite the current one.
  const activeBaseRef = useRef<string | null>(base)
  useEffect(() => {
    activeBaseRef.current = base
  }, [base])

  const refreshInfo = useCallback(
    async (signal?: AbortSignal) => {
      if (!base) return
      try {
        const res = await fetch(base, { signal })
        if (activeBaseRef.current !== base) return
        if (!res.ok) return setInfo(null)
        const body = (await res.json().catch(() => null)) as Partial<PreviewInfo> | null
        if (activeBaseRef.current !== base) return
        // Anything that is not this route's answer (an old server, a proxy page, a disabled feature) means "no preview", never a crash.
        if (!body || body.enabled !== true) return setInfo(null)
        setInfo({ enabled: true, sandbox: body.sandbox ?? null, ports: Array.isArray(body.ports) ? body.ports.filter((p) => Number.isInteger(p)) : [] })
      } catch {
        // Best effort: the button simply stays as it was.
      }
    },
    [base],
  )

  // Know whether to show the button at all, and look again after each turn finishes: the agent may just have started something.
  useEffect(() => {
    const lookup = new AbortController()
    void refreshInfo(lookup.signal)
    return () => lookup.abort()
  }, [conversationId, refreshInfo])
  const prevBusyRef = useRef(busy)
  useEffect(() => {
    const wasBusy = prevBusyRef.current
    prevBusyRef.current = busy
    if (wasBusy && !busy) void refreshInfo()
  }, [busy, refreshInfo])

  // While the pane is open, keep the port list current: servers come and go as the agent works.
  useEffect(() => {
    if (!open) return
    const timer = setInterval(() => void refreshInfo(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [open, refreshInfo])

  const mint = useCallback(
    async (forPort: number) => {
      if (!base) return
      setMinting(true)
      setError(null)
      try {
        const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ port: forPort }) })
        const body = (await res.json().catch(() => ({}))) as Partial<PreviewLink> & { error?: string }
        if (activeBaseRef.current !== base) return
        if (!res.ok || typeof body.url !== "string" || !/^https?:\/\//i.test(body.url) || !body.expiresAt) {
          throw new Error(body.error ?? "Could not open the preview.")
        }
        setLink({ url: body.url, expiresAt: body.expiresAt })
        setFrameKey((k) => k + 1)
      } catch (e) {
        if (activeBaseRef.current !== base) return
        setError(e instanceof Error ? e.message : "Could not open the preview.")
      } finally {
        if (activeBaseRef.current === base) setMinting(false)
      }
    },
    [base],
  )

  // The port in use: the user's choice while something still listens there, otherwise the first one that does. A new link is minted whenever that changes.
  const activePort = info && port !== null && info.ports.includes(port) ? port : (info?.ports[0] ?? null)
  const minted = useRef<number | null>(null)
  useEffect(() => {
    // Closed, or no app to show: forget the last link's port so reopening (or a new conversation on the same port) mints a fresh one.
    if (!open || activePort === null) {
      minted.current = null
      return
    }
    if (minted.current !== activePort) {
      minted.current = activePort
      void mint(activePort)
    }
  }, [open, activePort, mint])

  const enabled = Boolean(conversationId && info?.enabled && info.sandbox)
  const docked = enabled && !compact && open

  const reload = () => {
    if (activePort === null) return
    if (!link || link.expiresAt - Date.now() < REMINT_BEFORE_MS) void mint(activePort)
    else setFrameKey((k) => k + 1)
  }

  let bar: React.ReactNode = false
  if (enabled && info) {
    if (compact) {
      const openInFullScreen = () => {
        setError(null)
        if (info.ports.length === 0 && info.sandbox?.running) {
          setError("Nothing is listening yet. Ask the agent to start the app.")
          return
        }
        openFullScreen?.()
      }
      bar = (
        <div className="flex flex-col items-end gap-1 border-b border-default bg-surface-inset px-3 py-1.5">
          <Button variant="outline" size="sm" className="gap-1.5" onClick={openInFullScreen}>
            <MonitorPlay className="size-3.5" aria-hidden="true" />
            Open preview
          </Button>
          {error && <p role="alert" className="rounded bg-surface-panel px-2 py-1 text-xs text-status-danger shadow">{error}</p>}
        </div>
      )
    } else {
      bar = (
        <div className="hidden justify-end border-b border-default bg-surface-inset px-3 py-1.5 md:flex">
          <Button variant="outline" size="sm" className="gap-1.5" aria-pressed={open} onClick={() => setOpen((v) => !v)}>
            <MonitorPlay className="size-3.5" aria-hidden="true" />
            Preview
          </Button>
        </div>
      )
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className={THREAD_CLASS}>
        {bar}
        {children}
      </div>
      {docked && info && info.sandbox && (
        <aside aria-label="Live preview" className="flex min-w-0 basis-1/2 flex-col border-l border-default bg-surface-panel">
          <div className="flex items-center gap-2 border-b border-default px-3 py-2 text-sm">
            <label className="flex items-center gap-1.5 text-text-subtle">
              Port
              <select
                className="rounded border border-default bg-surface-panel px-1.5 py-0.5 text-text-primary"
                value={activePort ?? ""}
                disabled={info.ports.length === 0}
                onChange={(e) => setPort(Number(e.target.value))}
              >
                {info.ports.length === 0 && <option value="">none listening</option>}
                {info.ports.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            {minting && <Loader2 className="size-3.5 animate-spin text-text-subtle" aria-label="Opening preview" />}
            <div className="ml-auto flex items-center gap-1">
              <Button variant="ghost" size="icon" className="size-7" onClick={reload} disabled={activePort === null} aria-label="Reload preview">
                <RefreshCw className="size-3.5" aria-hidden="true" />
              </Button>
              {link && (
                <a
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="Open preview in a new tab"
                  className="inline-flex size-7 items-center justify-center rounded-md text-text-subtle hover:bg-surface-interactive hover:text-text-primary"
                >
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </a>
              )}
              <Button variant="ghost" size="icon" className="size-7" onClick={() => setOpen(false)} aria-label="Close preview">
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>
          <div className="relative min-h-0 flex-1 bg-surface-panel">
            {error && <p role="alert" className="p-4 text-sm text-status-danger">{error}</p>}
            {!error && activePort === null && (
              <div className="grid h-full place-items-center p-6 text-center text-sm text-text-subtle">
                {info.sandbox.running
                  ? "Nothing is listening yet. Ask the agent to start the app, and it will show up here."
                  : "The sandbox is asleep. Send the agent a message to wake it, then start the app."}
              </div>
            )}
            {!error && link && activePort !== null && (
              <iframe
                key={frameKey}
                title="Live preview"
                src={link.url}
                className="size-full border-0 bg-white"
                // No allow-top-navigation, allow-downloads, allow-pointer-lock or `allow=` features: the app is untrusted.
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                referrerPolicy="no-referrer"
              />
            )}
          </div>
        </aside>
      )}
    </div>
  )
}
