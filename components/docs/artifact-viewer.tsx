"use client"

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import Link from "next/link"
import { createPortal } from "react-dom"
import { ArrowLeft, ChevronLeft, ChevronRight, Maximize2, MessageSquarePlus, MessageSquareText, Sparkles, X } from "lucide-react"
import { ArtifactDeckControls, ArtifactSlidePicker } from "./artifact-deck-controls"
import { ArtifactPreview, type AnchorRequest, type AnchorResolutionMap, type FrameSelection, type PickedElement } from "./artifact-preview"
import { Button, buttonVariants } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import type { ElementFingerprint } from "@/lib/artifact-anchor-match"
import { anchoredPosition, COMPOSER_HEIGHT, COMPOSER_WIDTH, SELECTION_PILL_HEIGHT, SELECTION_PILL_WIDTH } from "@/lib/artifact-selection"
import { askAboutSelection, canAskAboutSelection } from "@/lib/ask-selection-bus"
import { artifactSelectionContext } from "@/lib/selection-context"
import type { ArtifactThumbnailDto } from "@/lib/artifacts"
// Type-only: lib/artifact-slides is server-only (cheerio) and is erased here.
import type { ArtifactSlideDto } from "@/lib/artifact-slides"

// The modifier that turns a click into a comment: Option on Apple devices, Alt elsewhere. Read on the client only,
// so the server render says "Alt" and a Mac corrects it without a hydration mismatch.
const subscribeNever = () => () => {}
const altKeyLabel = () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌥" : "Alt")

type AnchoredComment = {
  id: string
  authorName: string
  body: string
  replies?: { id: string; authorName: string; body: string }[]
  /** "OPEN" | "RESOLVED" — only root threads carry a meaningful status. */
  status?: string
  canModerate?: boolean
  elementAnchor?: { elementSelector: string | null; elementFingerprint: unknown; slideIndex?: number | null } | null
}

/**
 * Reply box inside a pin's detail card. Keyed by the pinned comment's id by the
 * caller, so its draft and error reset when a different pin is opened. It posts
 * to the same /api/comments endpoint as the Comments panel, so the reply is an
 * ordinary threaded reply that shows up there too.
 */
/**
 * Resolve / Reopen for a pinned thread, using the same PATCH the Comments panel
 * uses. Hidden when the API says the viewer can't moderate the comment.
 */
function PinStatusButton({ commentId, resolved, authorName, onChanged }: {
  commentId: string
  resolved: boolean
  authorName: string
  onChanged: (status: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  const toggle = async () => {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const response = await fetch(`/api/comments/${commentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: resolved ? "reopen" : "resolve" }),
      })
      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => null)
        throw new Error(typeof payload === "object" && payload && "error" in payload && typeof payload.error === "string" ? payload.error : "The thread status could not be changed.")
      }
      const updated = (await response.json().catch(() => null)) as { status?: string } | null
      onChanged(updated?.status ?? (resolved ? "OPEN" : "RESOLVED"))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The thread status could not be changed.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        aria-label={`${resolved ? "Reopen" : "Resolve"} thread by ${authorName}`}
        onClick={() => void toggle()}
      >
        {busy ? "Saving…" : resolved ? "Reopen" : "Resolve"}
      </Button>
      {error && <p role="alert" className="basis-full text-xs text-status-danger">{error}</p>}
    </>
  )
}

function PinReplyForm({ artifactId, parentId, authorName, onPosted }: {
  artifactId: string
  parentId: string
  authorName: string
  onPosted: (reply: { id: string; authorName: string; body: string }) => void
}) {
  const [draft, setDraft] = useState("")
  const [posting, setPosting] = useState(false)
  const [error, setError] = useState("")

  const send = async () => {
    if (!draft.trim() || posting) return
    setPosting(true)
    setError("")
    try {
      const response = await fetch("/api/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetType: "ARTIFACT", targetId: artifactId, parentId, body: draft }),
      })
      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => null)
        throw new Error(typeof payload === "object" && payload && "error" in payload && typeof payload.error === "string" ? payload.error : "The reply could not be posted.")
      }
      const created = (await response.json()) as { id: string; authorName?: string; body?: string }
      setDraft("")
      onPosted({ id: created.id, authorName: created.authorName ?? "You", body: created.body ?? draft })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The reply could not be posted.")
    } finally {
      setPosting(false)
    }
  }

  return (
    <form
      className="mt-2 space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      <Textarea
        aria-label={`Reply to ${authorName}`}
        placeholder="Reply…"
        rows={2}
        value={draft}
        disabled={posting}
        onChange={(event) => setDraft(event.target.value)}
      />
      {error && <p role="alert" className="text-xs text-status-danger">{error}</p>}
      <Button size="sm" type="submit" disabled={posting || !draft.trim()}>{posting ? "Posting…" : "Post reply"}</Button>
    </form>
  )
}

/**
 * Wraps ArtifactPreview with the native, same-origin "leave feedback" picker
 * and the pins for previously-anchored comments — shared by the docked
 * artifact detail view and the full-screen route so both get identical
 * pick/comment/pin behavior rather than two implementations drifting apart.
 *
 * Deliberately does its own small GET of `/api/comments` rather than reading
 * from the Discussion component's (components/comments/discussion.tsx)
 * internal state: Discussion only fetches once its panel has been opened at
 * least once, but pins need to render whenever the viewer is on screen,
 * panel open or not.
 *
 * With `slides` (a SLIDE_DECK Artifact) it shows one slide at a time, with
 * prev/next and arrow-key navigation. Feedback posted here carries the current
 * `slideIndex`, pins are filtered to the slide on screen, and "Comment on slide"
 * leaves a whole-slide comment with no element selector.
 */
export function ArtifactViewer({
  title,
  html,
  externalUrl,
  thumbnail,
  livePreviewSrc,
  artifactId,
  fullScreenHref,
  backHref,
  onFeedbackPosted,
  fill = false,
  bleed = false,
  slides,
  initialSlideIndex = 0,
  toolbarSlot,
}: {
  title: string
  html?: string
  externalUrl?: string | null
  thumbnail?: ArtifactThumbnailDto | null
  livePreviewSrc?: string | null
  artifactId: string
  /** Present only in the docked view — links out to the full-screen route. */
  fullScreenHref?: string
  /** Present only in the full-screen view — links back to the docked artifact page. */
  backHref?: string
  /** Called after a feedback comment is successfully posted (e.g. to refresh a sibling Discussion panel). */
  onFeedbackPosted?: () => void
  /** Full-screen route: stretch the preview to fill the viewport instead of the docked min-height floor. */
  fill?: boolean
  /** Edge-to-edge stage mode on the artifact detail page (fills available stage height and width). */
  bleed?: boolean
  /** Present only for a SLIDE_DECK Artifact; each slide is already sandboxed. */
  slides?: ArtifactSlideDto[]
  /** Zero-based slide to open on (clamped). */
  initialSlideIndex?: number
  /**
   * Docked view only: render the action toolbar (Leave feedback, View full
   * screen, …) into this element — the page header — instead of above the
   * preview. `undefined` keeps it inline; `null` means the slot has not mounted
   * yet, so nothing renders until it does.
   */
  toolbarSlot?: HTMLElement | null
}) {
  const isDeck = Boolean(slides && slides.length > 0)
  const slideCount = slides?.length ?? 0
  const [slideIndex, setSlideIndex] = useState(() => Math.min(Math.max(0, Math.trunc(initialSlideIndex) || 0), Math.max(0, slideCount - 1)))
  const currentSlide = isDeck ? slides?.[slideIndex] : undefined
  const activeHtml = currentSlide ? currentSlide.html : html
  const [slideWideDraft, setSlideWideDraft] = useState(false)
  const [picking, setPicking] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [picked, setPicked] = useState<PickedElement | null>(null)
  const [draft, setDraft] = useState("")
  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState("")
  const [comments, setComments] = useState<AnchoredComment[] | null>(null)
  const [resolutions, setResolutions] = useState<AnchorResolutionMap>({})
  const [refreshKey, setRefreshKey] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Quick comment: the text the reviewer has selected inside the preview, and a counter that asks the frame to drop it.
  const [selection, setSelection] = useState<FrameSelection | null>(null)
  const [clearSelectionSignal, setClearSelectionSignal] = useState(0)
  const altLabel = useSyncExternalStore(subscribeNever, altKeyLabel, () => "Alt")

  const load = useCallback(async () => {
    try {
      const query = new URLSearchParams({ targetType: "ARTIFACT", targetId: artifactId })
      const response = await fetch(`/api/comments?${query}`)
      if (!response.ok) return
      const data = (await response.json()) as { items?: AnchoredComment[] }
      setComments((data.items ?? []).filter((item) => item.elementAnchor))
    } catch {
      // A failed pin refresh leaves stale/no pins; it is not a broken viewer.
    }
  }, [artifactId])

  useEffect(() => {
    void load()
    // refreshKey is bumped after a successful post so the new pin appears
    // without a full page reload.
  }, [load, refreshKey])

  // In a deck, only the slide on screen has elements to pin to; a whole-slide
  // comment (no selector) has nothing to resolve and is listed instead.
  const visibleComments = useMemo(() => {
    if (!comments) return comments
    if (!isDeck) return comments
    return comments.filter((comment) => (comment.elementAnchor?.slideIndex ?? 0) === slideIndex)
  }, [comments, isDeck, slideIndex])
  const slideWideComments = isDeck ? (visibleComments ?? []).filter((comment) => !comment.elementAnchor?.elementSelector) : []

  const anchorsToResolve: AnchorRequest[] | undefined = useMemo(() => visibleComments
    ?.filter((comment) => !isDeck || comment.elementAnchor?.elementSelector)
    .map((comment) => ({
      commentId: comment.id,
      elementSelector: comment.elementAnchor?.elementSelector ?? null,
      elementFingerprint: (comment.elementAnchor?.elementFingerprint as ElementFingerprint | null) ?? null,
    })), [visibleComments, isDeck])

  const goToSlide = useCallback((next: number) => {
    if (!isDeck) return
    const clamped = Math.min(Math.max(0, next), slideCount - 1)
    if (clamped === slideIndex) return
    setSlideIndex(clamped)
    // Resolutions are geometry inside the previous slide's frame.
    setResolutions({})
    setSelectedId(null)
    setPicking(false)
    setPicked(null)
    setSelection(null)
    setSlideWideDraft(false)
    setDraft("")
    setPostError("")
  }, [isDeck, slideCount, slideIndex])

  useEffect(() => {
    if (!isDeck || pickerOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return
      if (event.key === "ArrowRight" || event.key === "PageDown") { event.preventDefault(); goToSlide(slideIndex + 1) }
      else if (event.key === "ArrowLeft" || event.key === "PageUp") { event.preventDefault(); goToSlide(slideIndex - 1) }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isDeck, pickerOpen, goToSlide, slideIndex])

  const startPicking = () => {
    setSelectedId(null)
    setPicked(null)
    setSlideWideDraft(false)
    setPostError("")
    setPicking(true)
  }
  const cancelPicking = () => setPicking(false)
  const dropFrameSelection = () => {
    setSelection(null)
    setClearSelectionSignal((value) => value + 1)
  }
  const cancelDraft = () => {
    if (picked) dropFrameSelection()
    setPicked(null)
    setSlideWideDraft(false)
    setDraft("")
    setPostError("")
  }

  const postingRef = useRef(false)
  const submit = async () => {
    if (postingRef.current || (!picked && !slideWideDraft) || !draft.trim()) return
    postingRef.current = true
    setPosting(true)
    setPostError("")
    try {
      const response = await fetch("/api/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetType: "ARTIFACT",
          targetId: artifactId,
          body: draft,
          elementAnchor: {
            pageUrl: window.location.href,
            pagePath: window.location.pathname,
            elementSelector: picked?.selector ?? null,
            elementFingerprint: picked?.fingerprint ?? null,
            ...(isDeck ? { slideIndex } : {}),
          },
        }),
      })
      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => null)
        const message = typeof payload === "object" && payload && "error" in payload && typeof payload.error === "string" ? payload.error : "The comment could not be posted."
        throw new Error(message)
      }
      if (picked) dropFrameSelection()
      setPicked(null)
      setSlideWideDraft(false)
      setDraft("")
      setRefreshKey((value) => value + 1)
      onFeedbackPosted?.()
    } catch (error) {
      setPostError(error instanceof Error ? error.message : "The comment could not be posted.")
    } finally {
      postingRef.current = false
      setPosting(false)
    }
  }

  const staleCount = Object.values(resolutions).filter((resolution) => resolution.status === "stale").length

  const quote = picked?.fingerprint.quote
  // A pick that reported where it sits gets a popover at the element; anything else keeps the docked form.
  const popoverPicked = picked?.geometry ? picked : null
  const dockedPicked = picked && !picked.geometry ? picked : null

  const startCommentOnSelection = (current: FrameSelection) => {
    setSelectedId(null)
    setSlideWideDraft(false)
    setPostError("")
    setPicking(false)
    setPicked({ selector: current.selector, fingerprint: current.fingerprint, geometry: current.rect })
    setSelection(null)
  }
  const askAboutFrameSelection = (current: FrameSelection) => {
    const context = artifactSelectionContext({ id: artifactId, title }, window.location.pathname)
    if (askAboutSelection(current.text, context)) dropFrameSelection()
  }

  const renderQuickCommentOverlay = (box: { width: number; height: number }) => {
    if (popoverPicked?.geometry) {
      const position = anchoredPosition(popoverPicked.geometry, box, { width: Math.min(COMPOSER_WIDTH, box.width - 16), height: COMPOSER_HEIGHT })
      return (
        <div
          role="dialog"
          aria-label="Comment on selection"
          data-testid="artifact-comment-popover"
          className="pointer-events-auto absolute rounded-xl border border-border-default bg-surface-panel p-3 shadow-xl"
          style={{ left: position.left, top: position.top, width: Math.min(COMPOSER_WIDTH, box.width - 16) }}
        >
          {popoverForm}
        </div>
      )
    }
    if (!selection || picking || picked || slideWideDraft) return null
    const position = anchoredPosition(selection.rect, box, { width: SELECTION_PILL_WIDTH, height: SELECTION_PILL_HEIGHT })
    const canAsk = canAskAboutSelection()
    return (
      <div
        role="toolbar"
        aria-label="Selection actions"
        data-testid="artifact-selection-pill"
        // Keeps the preview's text selection alive through the click.
        onMouseDown={(event) => event.preventDefault()}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); dropFrameSelection() } }}
        className="pointer-events-auto absolute flex items-center gap-1 rounded-full border border-border-default bg-surface-panel p-1 text-xs shadow-md"
        style={{ left: position.left, top: position.top }}
      >
        <button
          type="button"
          onClick={() => startCommentOnSelection(selection)}
          className="flex items-center gap-1.5 rounded-full px-3 py-1 text-text-primary hover:bg-surface-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MessageSquarePlus className="size-3.5 text-primary" aria-hidden />
          Comment
        </button>
        {canAsk && (
          <button
            type="button"
            title="Ask Compass about this"
            onClick={() => askAboutFrameSelection(selection)}
            className="flex items-center gap-1.5 rounded-full px-3 py-1 text-text-primary hover:bg-surface-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Sparkles className="size-3.5 text-primary" aria-hidden />
            Ask…
          </button>
        )}
      </div>
    )
  }

  const previewEl = (
    <ArtifactPreview
      title={title}
      html={activeHtml}
      externalUrl={externalUrl}
      thumbnail={thumbnail}
      livePreviewSrc={livePreviewSrc}
      fill={fill}
      bleed={bleed}
      holdPrevious
      settleOnReady={!isDeck}
      pickMode={picking}
      quickComment
      onSelectionChange={setSelection}
      clearSelectionSignal={clearSelectionSignal}
      renderOverlay={(box) => renderQuickCommentOverlay(box)}
      onElementPicked={(element) => {
        setSelectedId(null)
        setSelection(null)
        setSlideWideDraft(false)
        setPostError("")
        setPicked(element)
        setPicking(false)
      }}
      onPickModeExited={() => setPicking(false)}
      anchorsToResolve={anchorsToResolve}
      onAnchorsResolved={(next) => setResolutions((current) => ({ ...current, ...next }))}
      resolutions={resolutions}
      renderPin={(commentId, resolution) => {
        const comment = comments?.find((item) => item.id === commentId)
        const selected = selectedId === commentId
        return (
          <>
            {selected && (
              <span
                aria-hidden
                className="pointer-events-none absolute rounded-sm border-2 border-primary bg-primary/10"
                style={{ left: 0, top: 0, width: resolution.geometry.width, height: resolution.geometry.height }}
              />
            )}
            <button
              type="button"
              aria-label={comment ? `Feedback from ${comment.authorName}${comment.status === "RESOLVED" ? " (resolved)" : ""}: ${comment.body.slice(0, 80)}` : "Feedback pin"}
              aria-pressed={selected}
              title={comment?.body}
              onClick={() => setSelectedId((current) => (current === commentId ? null : commentId))}
              className={`relative flex size-6 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border-2 border-white text-[11px] font-semibold shadow-md transition-transform hover:scale-110 ${comment?.status === "RESOLVED" ? "bg-muted text-muted-foreground" : "bg-primary text-primary-foreground"} ${selected ? "scale-125 ring-2 ring-primary/40" : ""}`}
              style={{ opacity: (resolution.confidence < 1 || comment?.status === "RESOLVED") && !selected ? 0.7 : 1 }}
            >
              {comment?.status === "RESOLVED" ? "✓" : "!"}
            </button>
          </>
        )
      }}
    />
  )

  const selectedComment = selectedId ? comments?.find((item) => item.id === selectedId) : undefined
  const pinQuote = (() => {
    const fingerprint = selectedComment?.elementAnchor?.elementFingerprint
    const value = fingerprint && typeof fingerprint === "object" ? (fingerprint as { quote?: unknown }).quote : undefined
    return typeof value === "string" && value ? value.slice(0, 500) : null
  })()
  const selectedCard = selectedComment && !picked && !slideWideDraft && (
    <div
      role="dialog"
      aria-label={`Feedback from ${selectedComment.authorName}`}
      className={`absolute z-20 rounded-xl border border-border-default bg-surface-panel p-3 text-sm shadow-xl ${fill ? "bottom-20 left-1/2 w-[min(32rem,calc(100%-2rem))] -translate-x-1/2" : bleed ? "bottom-4 left-1/2 w-[min(32rem,calc(100%-2rem))] -translate-x-1/2" : "inset-x-3 bottom-3"}`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium text-text-primary">
          {selectedComment.authorName}
          {selectedComment.status === "RESOLVED" && <span className="ml-2 rounded bg-surface-inset px-1.5 py-0.5 text-[10px] font-normal text-text-subtle">Resolved</span>}
        </p>
        <button
          type="button"
          aria-label="Close feedback"
          className="rounded p-0.5 text-text-subtle hover:bg-surface-inset hover:text-text-primary"
          onClick={() => setSelectedId(null)}
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <div className="mt-1 max-h-48 overflow-y-auto">
        {pinQuote && <blockquote className="mb-1 border-l-2 border-border-default pl-2 text-xs italic text-text-subtle">“{pinQuote}”</blockquote>}
        <p className="whitespace-pre-wrap break-words text-text-secondary">{selectedComment.body}</p>
        {(selectedComment.replies ?? []).length > 0 && (
          <ul aria-label="Replies" className="mt-2 space-y-2 border-l-2 border-border-default pl-3">
            {(selectedComment.replies ?? []).map((reply) => (
              <li key={reply.id} className="break-words">
                <p className="text-xs font-medium text-text-primary">{reply.authorName}</p>
                <p className="whitespace-pre-wrap text-text-secondary">{reply.body}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
      {selectedComment.canModerate && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <PinStatusButton
            key={selectedComment.id}
            commentId={selectedComment.id}
            resolved={selectedComment.status === "RESOLVED"}
            authorName={selectedComment.authorName}
            onChanged={(status) => {
              setComments((current) => (current ?? []).map((item) => item.id === selectedComment.id ? { ...item, status } : item))
              onFeedbackPosted?.()
            }}
          />
        </div>
      )}
      <PinReplyForm
        key={selectedComment.id}
        artifactId={artifactId}
        parentId={selectedComment.id}
        authorName={selectedComment.authorName}
        onPosted={(reply) => {
          // Append locally so the reply shows immediately without a refetch.
          setComments((current) => (current ?? []).map((item) => item.id === selectedComment.id ? { ...item, replies: [...(item.replies ?? []), reply] } : item))
          onFeedbackPosted?.()
        }}
      />
    </div>
  )

  const commentsList = slideWideComments.length > 0 && (
    <div className={fill || (bleed && slideWideDraft) ? "max-h-32 overflow-y-auto border-b border-border-default pb-2 text-xs" : bleed ? "max-h-28 overflow-y-auto text-xs" : "rounded-lg border border-border-default p-3 text-xs"}>
      <p className="font-medium text-text-primary">
        {slideWideComments.length} comment{slideWideComments.length === 1 ? "" : "s"} on this slide
      </p>
      <ul className="mt-1 space-y-1 text-text-secondary">
        {slideWideComments.map((comment) => (
          <li key={comment.id} className="break-words"><span className="font-medium">{comment.authorName}:</span> {comment.body.length > 140 ? `${comment.body.slice(0, 140)}…` : comment.body}</li>
        ))}
      </ul>
    </div>
  )

  const buildForm = (popover: boolean) => (
    <form
      className={popover || fill || bleed ? "space-y-2" : "space-y-2 rounded-lg border border-border-default p-3"}
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
      onKeyDown={popover ? (event) => { if (event.key === "Escape") { event.stopPropagation(); cancelDraft() } } : undefined}
    >
      <p className={popover ? "line-clamp-2 break-words text-xs text-text-subtle" : "text-xs text-text-subtle"}>
        {picked ? (
          <>
            {quote ? `Commenting on “${quote.length > 160 ? `${quote.slice(0, 160)}…` : quote}”` : (
              <>
                Commenting on: {picked.fingerprint.tag ?? "element"}
                {picked.fingerprint.text ? ` "${picked.fingerprint.text}"` : ""}
              </>
            )}
            {isDeck ? ` on slide ${slideIndex + 1}` : ""}
          </>
        ) : (
          <>Commenting on slide {slideIndex + 1}{currentSlide?.title ? ` · ${currentSlide.title}` : ""}</>
        )}
      </p>
      <Textarea
        autoFocus
        aria-label="Anchored feedback"
        placeholder="What should change here?"
        value={draft}
        disabled={posting}
        onChange={(event) => setDraft(event.target.value)}
      />
      {postError && <p role="alert" className="text-xs text-status-danger">{postError}</p>}
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={posting || !draft.trim()}>
          {posting ? "Posting…" : "Post feedback"}
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={cancelDraft}>
          Cancel
        </Button>
      </div>
    </form>
  )
  const formEl = (dockedPicked || slideWideDraft) && buildForm(false)
  const popoverForm = popoverPicked && buildForm(true)

  const statusEl = (
    <>
      {picking && (
        <p role="status" className="text-xs text-text-subtle">
          Click an element in the preview to attach feedback to it. Press Escape to cancel.
        </p>
      )}
      {staleCount > 0 && (
        <p role="status" className="text-xs text-status-warning">
          {staleCount} pinned comment{staleCount === 1 ? "" : "s"} could not be re-anchored precisely and may have moved.
        </p>
      )}
    </>
  )

  // Full-screen route: an edge-to-edge preview with everything else floating
  // over it, so nothing but the slide takes up layout space.
  if (fill) {
    const togglePicking = () => (picking ? cancelPicking() : startPicking())
    const toggleSlideComment = () => {
      if (slideWideDraft) { cancelDraft(); return }
      setPicking(false)
      setPicked(null)
      setPostError("")
      setSlideWideDraft(true)
    }
    const hasStatus = picking || staleCount > 0
    return (
      <div className="relative h-full w-full overflow-hidden bg-black">
        <div className="absolute inset-0">{previewEl}</div>
        {selectedCard}
        {hasStatus && (
          <div className="absolute left-1/2 top-4 z-30 max-w-[calc(100%-2rem)] -translate-x-1/2 space-y-1 rounded-full bg-[rgba(0,20,61,0.88)] px-4 py-1.5 shadow-lg backdrop-blur-md [&_p]:text-white/90 [&_p]:text-xs">
            {statusEl}
          </div>
        )}
        {(dockedPicked || slideWideDraft) && (
          <div className="absolute bottom-20 left-1/2 z-30 max-h-[70%] w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 space-y-2 overflow-y-auto rounded-xl border border-border-default bg-surface-panel p-3 shadow-xl">
            {slideWideDraft && commentsList}
            {formEl}
          </div>
        )}
        <ArtifactDeckControls
          isDeck={isDeck}
          slideIndex={slideIndex}
          slideCount={slideCount}
          picking={picking}
          onTogglePicking={togglePicking}
          slideCommentOpen={slideWideDraft}
          slideCommentCount={slideWideComments.length}
          onToggleSlideComment={toggleSlideComment}
          onPrev={() => goToSlide(slideIndex - 1)}
          onNext={() => goToSlide(slideIndex + 1)}
          onOpenPicker={() => setPickerOpen(true)}
          backHref={backHref ? (isDeck ? `${backHref}?slide=${slideIndex + 1}` : backHref) : undefined}
        />
        {pickerOpen && slides && (
          <ArtifactSlidePicker
            slides={slides}
            currentIndex={slideIndex}
            onClose={() => setPickerOpen(false)}
            onSelect={(index) => { goToSlide(index); setPickerOpen(false) }}
          />
        )}
      </div>
    )
  }

  // Slotted into the page header, labels collapse to icons when the content
  // column narrows (aria-label keeps the accessible name) so the artifact title
  // always retains readable width alongside the inspector drawer. Inline, always show.
  const label = (text: string) => toolbarSlot === undefined ? text : <span className="hidden @4xl:inline">{text}</span>
  const toolbarButtons = (
    <>
      <Button
        type="button"
        variant={picking ? "default" : "outline"}
        size="sm"
        aria-pressed={picking}
        aria-label={picking ? "Cancel picking" : "Leave feedback"}
        title={picking ? "Cancel picking" : `Leave feedback. You can also select text, or ${altLabel}-click an element, to comment without this button.`}
        onClick={() => (picking ? cancelPicking() : startPicking())}
      >
        <MessageSquarePlus aria-hidden />
        {label(picking ? "Cancel picking" : "Leave feedback")}
      </Button>
      {!picking && (
        <span className="hidden text-xs text-text-subtle @4xl:inline" data-testid="artifact-quick-comment-hint">
          Select text or {altLabel}-click to comment
        </span>
      )}
      {fullScreenHref && (
        <Link href={isDeck ? `${fullScreenHref}?slide=${slideIndex + 1}` : fullScreenHref} aria-label="View full screen" title="View full screen" className={buttonVariants({ variant: "outline", size: "sm" })}>
          <Maximize2 aria-hidden />
          {label("View full screen")}
        </Link>
      )}
      {isDeck && (
        <Button
          type="button"
          variant={slideWideDraft ? "default" : "outline"}
          size="sm"
          aria-label="Comment on slide"
          title="Comment on slide"
          onClick={() => { setPicking(false); setPicked(null); setPostError(""); setSlideWideDraft(true) }}
        >
          <MessageSquareText aria-hidden />
          {label("Comment on slide")}
        </Button>
      )}
      {backHref && (
        <Link href={isDeck ? `${backHref}?slide=${slideIndex + 1}` : backHref} className={buttonVariants({ variant: "outline", size: "sm" })}>
          <ArrowLeft aria-hidden />
          Back to artifact
        </Link>
      )}
    </>
  )

  if (bleed) {
    const hasStatus = picking || staleCount > 0
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        {toolbarSlot === undefined ? <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-default bg-surface-panel px-3 py-1.5">{toolbarButtons}</div> : toolbarSlot && createPortal(toolbarButtons, toolbarSlot)}
        {isDeck && currentSlide && (
          <nav aria-label="Slides" className="flex shrink-0 items-center gap-2 border-b border-border-default bg-surface-panel px-3 py-1.5">
            <Button type="button" variant="outline" size="sm" aria-label="Previous slide" disabled={slideIndex === 0} onClick={() => goToSlide(slideIndex - 1)}>
              <ChevronLeft aria-hidden />
            </Button>
            <p aria-live="polite" className="min-w-0 truncate text-sm text-text-secondary">
              <span className="font-medium text-text-primary">Slide {slideIndex + 1} of {slideCount}</span>
              {currentSlide.title ? ` · ${currentSlide.title}` : ""}
            </p>
            <Button type="button" variant="outline" size="sm" aria-label="Next slide" disabled={slideIndex >= slideCount - 1} onClick={() => goToSlide(slideIndex + 1)}>
              <ChevronRight aria-hidden />
            </Button>
          </nav>
        )}
        {hasStatus && (
          <div className="shrink-0 space-y-1 border-b border-border-default bg-surface-inset px-3 py-1.5">
            {statusEl}
          </div>
        )}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {previewEl}
          {selectedCard}
          {(dockedPicked || slideWideDraft) && (
            <div className="absolute bottom-4 left-1/2 z-20 max-h-[70%] w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 space-y-2 overflow-y-auto rounded-xl border border-border-default bg-surface-panel p-3 shadow-xl">
              {slideWideDraft && commentsList}
              {formEl}
            </div>
          )}
        </div>
        {!picked && !slideWideDraft && slideWideComments.length > 0 && (
          <div className="shrink-0 border-t border-border-default bg-surface-panel px-4 py-2">
            {commentsList}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {toolbarSlot === undefined ? <div className="flex flex-wrap items-center gap-2">{toolbarButtons}</div> : toolbarSlot && createPortal(toolbarButtons, toolbarSlot)}
      {isDeck && currentSlide && (
        <nav aria-label="Slides" className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" aria-label="Previous slide" disabled={slideIndex === 0} onClick={() => goToSlide(slideIndex - 1)}>
            <ChevronLeft aria-hidden />
          </Button>
          <p aria-live="polite" className="min-w-0 truncate text-sm text-text-secondary">
            <span className="font-medium text-text-primary">Slide {slideIndex + 1} of {slideCount}</span>
            {currentSlide.title ? ` · ${currentSlide.title}` : ""}
          </p>
          <Button type="button" variant="outline" size="sm" aria-label="Next slide" disabled={slideIndex >= slideCount - 1} onClick={() => goToSlide(slideIndex + 1)}>
            <ChevronRight aria-hidden />
          </Button>
        </nav>
      )}
      {statusEl}
      <div className="relative">
        {previewEl}
        {selectedCard}
      </div>
      {commentsList}
      {formEl}
    </div>
  )
}
