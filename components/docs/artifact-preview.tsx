"use client"

import { useEffect, useState } from "react"
import { ExternalLink } from "lucide-react"
import {
  ARTIFACT_IFRAME_SANDBOX,
  ARTIFACT_PREVIEW_MESSAGE_SCOPE,
  ARTIFACT_PREVIEW_READY_TIMEOUT_MS,
  ArtifactSandboxedFrame,
  type AnchorRequest,
  type AnchorResolutionMap,
  type FrameSelection,
  type PickedElement,
} from "@/components/artifact-sandboxed-frame"
import type { AnchorResolution } from "@/lib/artifact-anchor-match"
import type { ArtifactThumbnailDto } from "@/lib/artifacts"
import { parseGoogleDriveLink } from "@/lib/google-drive-links"
import type { ReactNode } from "react"

export { ARTIFACT_IFRAME_SANDBOX, ARTIFACT_PREVIEW_MESSAGE_SCOPE, ARTIFACT_PREVIEW_READY_TIMEOUT_MS }
export type { AnchorRequest, AnchorResolutionMap, FrameSelection, PickedElement }

type AnchoredResolution = Extract<AnchorResolution, { status: "anchored" }>

/**
 * Sandbox for a Google viewer frame. Unlike ARTIFACT_IFRAME_SANDBOX this frame is
 * cross-origin and *not* our content: it needs scripts and its own origin's
 * storage to use the reader's Google session, and popups so its "Open in Docs"
 * affordances work. It gets no `allow-forms` (nothing to submit in a viewer),
 * no `allow-top-navigation` (it cannot redirect this page), and
 * `allow-same-origin` grants it nothing on *our* origin, which it does not share.
 */
export const GOOGLE_DRIVE_IFRAME_SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" as const

export function ArtifactPreview({
  title,
  html,
  externalUrl,
  thumbnail,
  livePreviewSrc,
  pickMode,
  onElementPicked,
  onPickModeExited,
  anchorsToResolve,
  onAnchorsResolved,
  resolutions,
  renderPin,
  fill,
  bleed = false,
  holdPrevious = false,
  settleOnReady = false,
  quickComment,
  onSelectionChange,
  clearSelectionSignal,
  renderOverlay,
}: {
  title: string
  html?: string
  externalUrl?: string | null
  /** A captured screenshot of the external page, when one exists (capture_screenshot). */
  thumbnail?: ArtifactThumbnailDto | null
  /** A running preview to frame above the link card (V0_CHAT artifacts). */
  livePreviewSrc?: string | null
  pickMode?: boolean
  onElementPicked?: (picked: PickedElement) => void
  onPickModeExited?: () => void
  anchorsToResolve?: AnchorRequest[]
  onAnchorsResolved?: (resolutions: AnchorResolutionMap) => void
  resolutions?: AnchorResolutionMap
  renderPin?: (commentId: string, resolution: AnchoredResolution) => ReactNode
  fill?: boolean
  /** Edge-to-edge stage mode on the artifact detail page. */
  bleed?: boolean
  /** Keep the previous HTML on screen until the new one has loaded and fitted (slide decks), instead of blanking between. */
  holdPrevious?: boolean
  /** Plain documents never report a slide fit, so release the held frame when the new one is ready instead. */
  settleOnReady?: boolean
  /** Opt-in: report text selections and let Alt/Option-click pick an element (see ArtifactSandboxedFrame). */
  quickComment?: boolean
  onSelectionChange?: (selection: FrameSelection | null) => void
  clearSelectionSignal?: number
  renderOverlay?: (box: { width: number; height: number }) => ReactNode
}) {
  const drive = externalUrl ? parseGoogleDriveLink(externalUrl) : null
  if (externalUrl && drive) {
    return <GoogleDrivePreview title={title} externalUrl={externalUrl} drive={drive} fill={fill} bleed={bleed} />
  }
  if (externalUrl && bleed && livePreviewSrc) {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <iframe
          src={livePreviewSrc}
          title={`Live preview of ${title}`}
          loading="lazy"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          className="block min-h-0 w-full flex-1 border-0 bg-surface-base"
        />
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-default bg-surface-panel px-4 py-2 text-xs text-text-subtle">
          <p>Live preview of the latest v0 version. It expires after a while — reload this page for a fresh one, or open the chat in v0.</p>
          <a href={externalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 font-medium text-primary hover:text-primary/80">
            Open external artifact <ExternalLink className="size-3.5" />
          </a>
        </div>
      </div>
    )
  }
  if (externalUrl) {
    return <div className="space-y-3">
      {livePreviewSrc && <div className={fill ? "h-[80vh]" : undefined}>
        {/* v0's own running app. It is a different origin from Compass, so the
            sandbox only has to let that app run; it never reaches Compass. */}
        <iframe
          src={livePreviewSrc}
          title={`Live preview of ${title}`}
          loading="lazy"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          className="block h-[70vh] min-h-[420px] w-full rounded-lg border border-border-default bg-surface-base"
        />
        <p className="mt-1 text-xs text-text-subtle">Live preview of the latest v0 version. It expires after a while — reload this page for a fresh one, or open the chat in v0.</p>
      </div>}
    <div className="rounded-lg border border-border-default bg-surface-panel p-4 text-center sm:p-8">
      {thumbnail && <a href={externalUrl} target="_blank" rel="noopener noreferrer" className="mb-4 block overflow-hidden rounded-md border border-border-default bg-surface-base">
        {/* A plain <img>, not next/image: the source is an authenticated, no-store
            route, which the image optimizer would fetch without the reader's
            session and cache across readers. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={thumbnail.src}
          width={thumbnail.width}
          height={thumbnail.height}
          alt={`Screenshot of ${title}`}
          loading="lazy"
          className="block h-auto w-full"
        />
      </a>}
      <div className="mb-2 text-xs font-medium uppercase tracking-wide text-text-subtle">External</div>
      <a href={externalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 text-primary hover:text-primary/80 font-medium">
        Open external artifact <ExternalLink className="size-4" />
      </a>
      <p className="mt-2 text-xs text-text-subtle break-all">{externalUrl}</p>
      {thumbnail && <p className="mt-1 text-xs text-text-disabled">Screenshot captured <time dateTime={thumbnail.capturedAt}>{new Date(thumbnail.capturedAt).toLocaleString()}</time></p>}
    </div>
    </div>
  }
  if (!html) return <div className={bleed ? "grid min-h-0 flex-1 place-items-center p-6" : undefined}><p className="text-sm text-text-subtle">Preview content is unavailable.</p></div>
  return <ArtifactFrameStack
    title={title}
    html={html}
    holdPrevious={holdPrevious}
    settleOnReady={settleOnReady}
    pickMode={pickMode}
    onElementPicked={onElementPicked}
    onPickModeExited={onPickModeExited}
    anchorsToResolve={anchorsToResolve}
    onAnchorsResolved={onAnchorsResolved}
    resolutions={resolutions}
    renderPin={renderPin}
    quickComment={quickComment}
    onSelectionChange={onSelectionChange}
    clearSelectionSignal={clearSelectionSignal}
    renderOverlay={renderOverlay}
    fill={fill}
    bleed={bleed}
  />
}

/**
 * A Google Drive / Docs link, previewed read-only through Google's own viewer.
 *
 * Compass stores only the URL and never reads the file, so what appears here is
 * decided by Google using the *reader's* session: someone with access sees the
 * file, someone without sees Google's sign-in or request-access page. Some
 * browsers (Safari, Firefox strict mode) block third-party cookies in frames, so
 * even a reader with access can get a sign-in page here. "Open in Google" is
 * therefore always shown, not just on failure — the frame gives no load signal
 * that would let us show it only when needed.
 */
function GoogleDrivePreview({ title, externalUrl, drive, fill, bleed = false }: {
  title: string
  externalUrl: string
  drive: NonNullable<ReturnType<typeof parseGoogleDriveLink>>
  fill?: boolean
  bleed?: boolean
}) {
  if (bleed) {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-default bg-surface-panel px-4 py-1.5">
          <span className="rounded-full border border-border-default bg-surface-inset px-2.5 py-0.5 text-xs font-medium text-text-subtle">{drive.label}</span>
          <a href={externalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:text-primary/80">
            Open in Google <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </div>
        {drive.embedUrl
          ? <iframe
              src={drive.embedUrl}
              title={`${title} — ${drive.label} preview`}
              sandbox={GOOGLE_DRIVE_IFRAME_SANDBOX}
              referrerPolicy="no-referrer"
              loading="lazy"
              allow=""
              className="min-h-0 w-full flex-1 border-0 bg-surface-base"
            />
          : <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto p-6">
              <div className="max-w-lg rounded-lg border border-border-default bg-surface-panel p-6 text-center text-sm text-text-subtle">
                {drive.label}s are interactive, so Compass does not embed them. Use “Open in Google” to view this one.
              </div>
            </div>}
        <div className="shrink-0 border-t border-border-default bg-surface-panel px-4 py-2 text-xs text-text-subtle">
          <p>Compass saves only this link, not the file. The preview is Google’s viewer running as you, so you see it only if your Google account has access. If it shows a sign-in page, use “Open in Google”.</p>
          <p className="mt-0.5 truncate text-text-disabled" title={externalUrl}>{externalUrl}</p>
        </div>
      </div>
    )
  }
  return <div className={fill ? "flex h-full flex-col gap-3" : "flex flex-col gap-3"}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="rounded-full border border-border-default bg-surface-panel px-2 py-0.5 text-xs font-medium text-text-subtle">{drive.label}</span>
      <a href={externalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:text-primary/80">
        Open in Google <ExternalLink className="size-4" aria-hidden />
      </a>
    </div>
    {drive.embedUrl
      ? <iframe
          src={drive.embedUrl}
          title={`${title} — ${drive.label} preview`}
          sandbox={GOOGLE_DRIVE_IFRAME_SANDBOX}
          referrerPolicy="no-referrer"
          loading="lazy"
          allow=""
          className={`w-full rounded-lg border border-border-default bg-surface-base ${fill ? "min-h-0 flex-1" : "h-[70vh] min-h-[420px]"}`}
        />
      : <div className="rounded-lg border border-border-default bg-surface-panel p-4 text-center text-sm text-text-subtle sm:p-8">
          {drive.label}s are interactive, so Compass does not embed them. Use “Open in Google” to view this one.
        </div>}
    <p className="text-xs text-text-subtle">
      Compass saves only this link, not the file. The preview is Google’s viewer running as you, so you see it only if your Google account has access. If it shows a sign-in page, use “Open in Google”.
    </p>
    <p className="break-all text-xs text-text-disabled">{externalUrl}</p>
  </div>
}

/** Longest a superseded frame stays underneath if the new one never reports settled, in ms. */
const PREVIOUS_FRAME_MAX_MS = ARTIFACT_PREVIEW_READY_TIMEOUT_MS + 2_500

type StackedFrame = { id: number; html: string }

/**
 * Renders the sandboxed frame for `html`. Switching `html` remounts a fresh
 * frame (a new document, a new handshake). With `holdPrevious` the old frame
 * stays mounted underneath, inert, until the new one reports its slide fit
 * settled, so stepping between slides never shows a blank or black frame while
 * the next slide loads and is hidden awaiting its fit.
 */
function ArtifactFrameStack({ html, holdPrevious, settleOnReady, ...frameProps }: {
  title: string
  html: string
  holdPrevious: boolean
  settleOnReady: boolean
  pickMode?: boolean
  onElementPicked?: (picked: PickedElement) => void
  onPickModeExited?: () => void
  anchorsToResolve?: AnchorRequest[]
  onAnchorsResolved?: (resolutions: AnchorResolutionMap) => void
  resolutions?: AnchorResolutionMap
  renderPin?: (commentId: string, resolution: AnchoredResolution) => ReactNode
  quickComment?: boolean
  onSelectionChange?: (selection: FrameSelection | null) => void
  clearSelectionSignal?: number
  renderOverlay?: (box: { width: number; height: number }) => ReactNode
  fill?: boolean
  bleed?: boolean
}) {
  const [frames, setFrames] = useState<StackedFrame[]>(() => [{ id: 0, html }])
  const latest = frames[frames.length - 1]
  if (latest.html !== html) {
    const next = { id: latest.id + 1, html }
    setFrames(holdPrevious ? [...frames, next] : [next])
  }

  const stacked = frames.length > 1
  const latestId = latest.id
  useEffect(() => {
    if (!stacked) return
    const timer = window.setTimeout(() => setFrames((current) => current.filter((frame) => frame.id === latestId)), PREVIOUS_FRAME_MAX_MS)
    return () => window.clearTimeout(timer)
  }, [stacked, latestId])

  const settle = (id: number) => setFrames((current) => (current.some((frame) => frame.id < id) ? current.filter((frame) => frame.id >= id) : current))

  const containerClass = frameProps.bleed ? "relative flex h-full w-full min-h-0 min-w-0 flex-1 flex-col" : frameProps.fill ? "relative h-full" : "relative"

  // One uniform list, so a frame keeps its place (and its loaded document)
  // when it stops being the newest; moving an iframe in the tree would reload it.
  return <div className={containerClass}>
    {frames.map((frame, index) => {
      const current = index === frames.length - 1
      return <div key={frame.id} aria-hidden={current ? undefined : true} className={current ? containerClass : "pointer-events-none absolute inset-0"}>
        {current
          ? <ArtifactSandboxedFrame {...frameProps} html={frame.html} transparent={stacked} onSettled={() => settle(frame.id)} onReady={settleOnReady ? () => settle(frame.id) : undefined} />
          : <ArtifactSandboxedFrame title={frameProps.title} html={frame.html} fill={frameProps.fill} bleed={frameProps.bleed} />}
      </div>
    })}
  </div>
}
