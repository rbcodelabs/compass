"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useEditor, EditorContent, type Editor } from "@tiptap/react";
import { type MarkdownStorage } from "tiptap-markdown";
import {
  Bold,
  Italic,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  Code2,
  ImageIcon,
  History,
  BookmarkPlus,
  MessageSquarePlus,
  MessageSquare,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  updateDoc,
  createDocVersion,
  addDocCommentWithTask,
  resolveDocComment,
  deleteDocComment,
  getDocLinkedTasks,
  restoreDocVersion,
  resolveDocEmbedRefs,
  setDecisionVote,
} from "@/app/[orgSlug]/[workspaceSlug]/docs/actions";
import { DocEmbedCardsProvider, type EmbedEditing } from "@/components/docs/doc-embed-cards";
import { createSlashController } from "@/components/docs/spec-slash-extension";
import { LinkPickerController } from "@/components/docs/compass-link-picker-extension";
import { CompassLinkPickerMenu } from "@/components/docs/compass-link-picker";
import { SpecSlashMenu, commandsForScopes, defaultRecordCreators, type RecordCreators, type SlashScope } from "@/components/docs/spec-slash-menu";
import { BlockSlashMenu } from "@/components/docs/block-slash-menu";
import { DocBubbleMenu } from "@/components/docs/doc-bubble-menu";
import { DocBlockHandle } from "@/components/docs/doc-block-handle";
import { patchEntityField } from "@/components/panels/panel-parts";
import { createDocumentSaveQueue } from "@/lib/document-save-queue";
import { DocProperties, type DocMetadata } from "@/components/docs/doc-properties";
import { normalizeDocKind, type DocKind } from "@/lib/doc-kinds";
import { LinkedTasksSection, type LinkedTaskData } from "@/components/tasks/linked-tasks-section";
import type { MemberData } from "@/lib/types";
import {
  DocVersionHistoryPanel,
  type DocVersionListItem,
} from "@/components/docs/doc-version-history-panel";
import {
  DocCommentsSidebar,
  type DocCommentItem,
} from "@/components/docs/doc-comments-sidebar";
import {
  setCommentHighlights,
  projectDocText,
  type CommentAnchorData,
} from "@/components/docs/comment-highlight-extension";
import { createDocEditorExtensions } from "@/components/docs/doc-editor-extensions";
import { resolveCommentAnchor } from "@/lib/comment-anchor";
import type { PanelPin } from "@/lib/panel-pin";
import { DocsLibraryButton } from "@/components/docs/docs-library-button";
import { DocCommentComposer, type ComposerPayload, type ComposerResult } from "@/components/docs/doc-comment-composer";
import type { MentionOptions } from "@/components/docs/mention-editor";
import { pinKind, type CommentTaskCardData } from "@/lib/comment-task-card";
import { announceAgentRun } from "@/lib/ui/agent-run-toast";
import { useLiveRefresh } from "@/hooks/use-live-refresh";
import { describeRemoteWriter, isTypingNow, type DocLastWriter } from "@/lib/doc-remote-update";
import { RemoteUpdateBanner, UpdatedJustNow } from "@/components/docs/remote-update-banner";

interface DocEditorProps {
  initialCommentsPin?: PanelPin;
  initialHistoryPin?: PanelPin;
  initialFocusedCommentId?: string | null;
  doc: {
    id: string;
    title: string;
    content: string | null;
    icon: string | null;
    revision?: string | null;
    /** Library kind (migration 117); null or absent when the doc has no type. */
    kind?: string | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    metadata: any;
  };
  versions: DocVersionListItem[];
  comments: DocCommentItem[];
  revalidatePathStr: string;
  orgSlug: string;
  workspaceSlug: string;
  workspaceId: string;
  linkedTasks: {
    deliveryTasks: LinkedTaskData[];
    linkableTasks: Array<{ id: string; title: string }>;
    members: MemberData[];
  };
  decisionAction?: React.ReactNode;
  /** Follow toggle, rendered beside the decision action. */
  followAction?: React.ReactNode;
  /** Publish-to-portal control, rendered under the title row. */
  publishAction?: React.ReactNode;
  /** What this doc is (Spec / Discovery Plan / unscoped), for SPEC docs. Rendered above the properties; read-only. */
  specHeader?: React.ReactNode;
  /**
   * Present only for SPEC docs: the records the doc specifies (from its scope links). It switches on the "/" menu, which offers only
   * what these scopes allow; an empty list (an unscoped spec) offers nothing.
   */
  specScopes?: SlashScope[];
  /** True for an org-wide read-only member: no edit controls on cards, no "/" menu. The page's own answer (resolveWorkspaceAccess), not a new permission model. */
  readOnly?: boolean;
  /** Test seam: how "/" creates records. Defaults to the existing assumption and task actions. */
  recordCreators?: RecordCreators;
  /** Test seam: how a card edit writes a record. Defaults to the record page's own patchEntityField. */
  patchRecordField?: EmbedEditing["patch"];
  /** Test seam: how a card vote is sent. Defaults to the setDecisionVote server action. */
  castVote?: EmbedEditing["vote"];
  /** People and agents the @ picker offers in comments. */
  mentionOptions?: MentionOptions;
  /** Agents that already hold a task from a comment in this doc. */
  confirmedAgentIds?: string[];
  /** Task card per comment id. */
  taskCards?: Record<string, CommentTaskCardData>;
  /** Who last wrote the doc, to name them when a live update arrives while the user has unsaved work. */
  lastWriter?: DocLastWriter;
}

/** A newer server copy of the doc than the one the editor was seeded from, held back because the user has unsaved work. */
interface RemoteDoc {
  revision: string;
  content: string | null;
  title: string;
  icon: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata: any;
  writer: string;
}

const UPDATED_INDICATOR_MS = 4_000;
const TYPING_RECHECK_MS = 500;

/** The reading column: ~700px of text plus the 2rem gutters (764px max). Title, toolbar and body all share it so they align. */
const DOC_COLUMN = "mx-auto w-full max-w-[764px]";

const NO_MENTION_OPTIONS: MentionOptions = { people: [], agents: [], outside: [] };

type SaveStatus = "idle" | "saving" | "saved" | "error";
type SaveChange =
  | { kind: "update"; data: { title?: string; content?: string; icon?: string; metadata?: DocMetadata; kind?: DocKind | null } }
  | { kind: "snapshot"; label?: string }
  | { kind: "restore"; versionId: string; onDone: (result: Awaited<ReturnType<typeof restoreDocVersion>>) => void };

interface PendingAnchor {
  anchorText: string;
  anchorStart: number;
  anchorEnd: number;
  anchorPrefix: string;
  anchorSuffix: string;
}

/** Capture a comment anchor from the editor's CURRENT selection, computed from
 * the plain-text projection (never the markdown). Returns null for an empty or
 * whitespace-only selection. */
function captureAnchor(editor: Editor): PendingAnchor | null {
  const { state } = editor;
  const { from, to } = state.selection;
  if (from === to) return null;

  const size = state.doc.content.size;
  const anchorText = state.doc.textBetween(from, to, "\n", "\n");
  if (!anchorText.trim()) return null;

  const fullText = state.doc.textBetween(0, size, "\n", "\n");
  const anchorStart = state.doc.textBetween(0, from, "\n", "\n").length;
  const anchorEnd = anchorStart + anchorText.length;

  return {
    anchorText,
    anchorStart,
    anchorEnd,
    anchorPrefix: fullText.slice(Math.max(0, anchorStart - 100), anchorStart),
    anchorSuffix: fullText.slice(anchorEnd, anchorEnd + 100),
  };
}

export function DocEditor({ doc, versions, comments: initialComments, revalidatePathStr, orgSlug, workspaceSlug, workspaceId, linkedTasks, decisionAction, followAction, publishAction, specHeader, specScopes, readOnly = false, recordCreators, patchRecordField, castVote, initialCommentsPin, initialHistoryPin, initialFocusedCommentId = null, mentionOptions = NO_MENTION_OPTIONS, confirmedAgentIds: initialConfirmedAgentIds = [], taskCards: initialTaskCards = {}, lastWriter }: DocEditorProps) {
  const [title, setTitle] = useState(doc.title);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  // Grow the one-row title textarea to its content (a long title wraps; it must never clip or scroll sideways).
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    // Browsers with `field-sizing: content` size the textarea natively; everywhere else measure it.
    if (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content")) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    // The wrap point moves when the width changes or the web font finishes loading.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(el);
    void document.fonts?.ready.then(fit);
    return () => observer?.disconnect();
  }, [title]);
  const [icon, setIcon] = useState(doc.icon ?? "");
  const [showIconInput, setShowIconInput] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoredMetadata, setRestoredMetadata] = useState<DocMetadata | null | undefined>(undefined);
  const [propertiesVersion, setPropertiesVersion] = useState(0);
  const [currentContent, setCurrentContent] = useState(doc.content);
  const [activeDocPanel, setActiveDocPanel] = useState<"comments" | "history" | null>(initialFocusedCommentId ? "comments" : null);
  const [showSaveVersionInput, setShowSaveVersionInput] = useState(false);
  const [isSavingVersion, setIsSavingVersion] = useState(false);

  // ── Linked tasks state ──────────────────────────────────────────────────────
  // Doc's page is a server component, not SWR-backed like the panels, so we
  // keep our own copy of the bundle and refetch it explicitly after a
  // mutation — the same pattern already used below for comments/versions.
  const [linkedTasksBundle, setLinkedTasksBundle] = useState(linkedTasks);
  const [tasksOpen, setTasksOpen] = useState(false);

  async function refreshLinkedTasks() {
    const bundle = await getDocLinkedTasks(workspaceId, doc.id);
    setLinkedTasksBundle(bundle);
  }

  // ── Inline comments state ──────────────────────────────────────────────────
  const [comments, setComments] = useState<DocCommentItem[]>(initialComments);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(() => {
    if (!initialFocusedCommentId) return null;
    const hit = initialComments.find((c) => c.id === initialFocusedCommentId);
    return hit ? (hit.parentId ?? hit.id) : null;
  });
  const didScrollInitialCommentRef = useRef(false);
  const [pendingAnchor, setPendingAnchor] = useState<PendingAnchor | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // Where the comment popover opens: the rect of whichever control started the comment (bubble or toolbar button), captured at click
  // time because the bubble hides as soon as the composer takes focus.
  const commentAnchorRect = useRef<DOMRect | null>(null);

  // The new-comment popover is a body-level, viewport-fixed panel (so no ancestor can be its containing block or
  // clip it) laid out as a flex column: the editor, picker and task fields scroll in the middle while the action
  // row stays pinned. Its box is kept inside the VISUAL viewport (which shrinks under an on-screen keyboard) at
  // every width, and recomputed whenever the viewport changes. It sits above the bottom nav (z 45 vs 40).
  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!pendingAnchor || !el) return;
    const place = () => {
      const vv = window.visualViewport;
      const vw = vv?.width ?? window.innerWidth;
      const vh = vv?.height ?? window.innerHeight;
      const ox = vv?.offsetLeft ?? 0;
      const oy = vv?.offsetTop ?? 0;
      const margin = 8;
      const width = Math.min(352, vw - margin * 2);
      const rect = commentAnchorRect.current ?? new DOMRect(ox + margin, oy + margin, 0, 0);
      // Prefer opening under the control that started it, but never so low that fewer than ~240px remain.
      const top = Math.max(oy + margin, Math.min(rect.bottom + 4, oy + vh - 240 - margin));
      const left = Math.min(Math.max(rect.left, ox + margin), ox + vw - width - margin);
      el.style.top = `${top}px`;
      el.style.left = `${left}px`;
      el.style.width = `${width}px`;
      el.style.maxHeight = `${Math.max(120, oy + vh - top - margin)}px`;
    };
    place();
    const vv = window.visualViewport;
    window.addEventListener("resize", place);
    window.addEventListener("orientationchange", place);
    vv?.addEventListener("resize", place);
    vv?.addEventListener("scroll", place);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("orientationchange", place);
      vv?.removeEventListener("resize", place);
      vv?.removeEventListener("scroll", place);
    };
  }, [pendingAnchor]);
  const [selectionEmpty, setSelectionEmpty] = useState(true);
  const [taskCards, setTaskCards] = useState<Record<string, CommentTaskCardData>>(initialTaskCards);
  const [confirmedAgentIds, setConfirmedAgentIds] = useState<string[]>(initialConfirmedAgentIds);

  // Comments are independent of the draft: a refresh that brings new, resolved or deleted comments applies even while the editor is dirty.
  // Only a change against the PREVIOUS server snapshot applies, so a refresh that started before the user's own optimistic post cannot
  // roll it back. The highlight and orphan effects below re-run from `comments`, which re-resolves every anchor.
  const commentsSignature = JSON.stringify([initialComments, initialTaskCards, initialConfirmedAgentIds]);
  const [seenCommentsSignature, setSeenCommentsSignature] = useState(commentsSignature);
  if (seenCommentsSignature !== commentsSignature) {
    setSeenCommentsSignature(commentsSignature);
    setComments(initialComments);
    setTaskCards(initialTaskCards);
    setConfirmedAgentIds(initialConfirmedAgentIds);
  }

  // ── Live updates from other writers (agents, other tabs, other people) ─────
  const [remote, setRemote] = useState<RemoteDoc | null>(null);
  const [justUpdated, setJustUpdated] = useState(false);
  const lastTypedAt = useRef(0);
  const queueState = useRef<"saving" | "saved" | "error" | "idle">("idle");
  const reconcileRef = useRef<() => void>(() => {});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const setScrollNode = useCallback((el: HTMLDivElement | null) => { scrollRef.current = el; setScrollEl(el); }, []);
  // Expose the editor pane's live inner width as --doc-pane-width so wide
  // GFM tables can break out past the 764px reading column without overflowing
  // into adjacent sidebars or creating page-level horizontal scroll.
  useEffect(() => {
    if (!scrollEl) return;
    const syncPaneWidth = () => {
      scrollEl.style.setProperty("--doc-pane-width", `${scrollEl.clientWidth}px`);
    };
    syncPaneWidth();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncPaneWidth);
    ro.observe(scrollEl);
    return () => {
      ro.disconnect();
    };
  }, [scrollEl]);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const compact = useCompactEditing();
  // "Saved" is a confirmation, not a status: it shows briefly after a save settles and then gets out of the way.
  const [savedVisible, setSavedVisible] = useState(false);
  const lastSavedTitle = useRef(doc.title);
  const shownMetadata = useRef(JSON.stringify(doc.metadata ?? null));
  // The Library type. Local state so the selector answers at once; a server refresh (our own save settling, or someone else's change) re-seeds it.
  const [docKind, setDocKind] = useState<DocKind | null>(normalizeDocKind(doc.kind));
  const [seenDocKind, setSeenDocKind] = useState(doc.kind ?? null);
  if (seenDocKind !== (doc.kind ?? null)) {
    // Derived during render rather than in an effect: the server's kind changed under us, so adopt it.
    setSeenDocKind(doc.kind ?? null);
    setDocKind(normalizeDocKind(doc.kind));
  }

  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingContent = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showSavedBriefly = useCallback((saved: boolean) => {
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = null;
    setSavedVisible(saved);
    if (saved) savedTimer.current = setTimeout(() => setSavedVisible(false), 2500);
  }, []);
  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);

  const saveQueue = useMemo(() => createDocumentSaveQueue<SaveChange>({
    revision: doc.revision,
    execute: async (change, token) => {
      if (change.kind === "snapshot") {
        await createDocVersion(doc.id, change.label, revalidatePathStr, token);
        return {};
      }
      if (change.kind === "restore") {
        setIsRestoring(true);
        try {
          const restored = await restoreDocVersion(change.versionId, revalidatePathStr, token);
          change.onDone(restored);
          return restored;
        } finally { setIsRestoring(false); }
      }
      return updateDoc(doc.id, change.data, revalidatePathStr, token);
    },
    onState: (state) => {
      queueState.current = state;
      showSavedBriefly(state === "saved");
      // A save settling is the moment a held-back server copy can be judged (our own revision is now known, or the save conflicted).
      if (state !== "saving") queueMicrotask(() => reconcileRef.current());
      setSaveStatus(state === "saved" && pendingContent.current !== null ? "saving" : state);
      setSaveError(state === "error" ? "Changes could not be saved. Your draft is still here. Retry; if another editor changed this page, copy your draft before reloading." : null);
    },
  // A server revalidation must not replace the queue's revision or unsaved draft.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [doc.id, revalidatePathStr]);

  const flushContent = useCallback(() => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = null;
    if (pendingContent.current === null) return;
    const content = pendingContent.current;
    pendingContent.current = null;
    void saveQueue.enqueue({ kind: "update", data: { content } }).catch(() => {});
  }, [saveQueue]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (pendingContent.current !== null || saveQueue.pending()) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", warn);
    return () => { window.removeEventListener("beforeunload", warn); flushContent(); };
  }, [saveQueue, flushContent]);

  const debouncedSaveContent = useCallback(
    (content: string) => {
      pendingContent.current = content;
      setSaveStatus("saving");
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
      debounceTimer.current = setTimeout(flushContent, 1200);
    },
    [flushContent]
  );

  // The extension is created once; its initial comment set is the open,
  // anchored comments from the server. Later changes are pushed imperatively
  // via setCommentHighlights (a meta transaction), never by re-instantiating.
  const initialAnchorData: CommentAnchorData[] = useMemo(
    () => toAnchorData(initialComments, initialTaskCards),
    // Only the initial value matters — subsequent updates flow through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // Embed cards read their live data through this; the workspace is the doc's, decided on the server.
  const docId = doc.id;
  const resolveEmbeds = useCallback((refs: Parameters<typeof resolveDocEmbedRefs>[1]) => resolveDocEmbedRefs(docId, refs), [docId]);

  // The markdown last known to be saved (or queued to be). An editor "update" whose markdown is identical is not an edit: StarterKit's
  // TrailingNode appends an empty paragraph to any doc that does not end in a paragraph (every Spec and Discovery Plan ends in a
  // heading) on the first ordinary transaction, which serializes to nothing. Saving it would rewrite the doc, and bump its
  // revision and updatedAt, every time it is merely viewed.
  const savedMarkdown = useRef<string | null>(null);

  // The "/" menu exists only for spec docs; the controller is shared between the editor plugin and the menu component.
  const slashController = useMemo(() => createSlashController(), []);
  const blockSlashController = useMemo(() => createSlashController(), []);
  // A spec doc with scopes keeps its record menu on "/"; every other doc gets the block menu.
  const blockSlashEnabled = !readOnly && !(specScopes && commandsForScopes(specScopes).length > 0);
  const linkPickerController = useMemo(() => new LinkPickerController(), []);
  const creators = useMemo(
    () => recordCreators ?? defaultRecordCreators({ orgSlug, workspaceSlug, revalidatePathStr }),
    [recordCreators, orgSlug, workspaceSlug, revalidatePathStr]
  );
  const embedEditing = useMemo<EmbedEditing>(
    () => ({
      editable: !readOnly,
      patch: patchRecordField ?? ((type, id, field, value) => patchEntityField(type, id, orgSlug, workspaceSlug, field, value)),
      vote: castVote ?? (async (requestId, questionIndex, option, revisionId) => {
        const result = await setDecisionVote(docId, requestId, questionIndex, option, revisionId);
        return "error" in result ? result.error : null;
      }),
    }),
    [readOnly, patchRecordField, castVote, docId, orgSlug, workspaceSlug]
  );

  const editor = useEditor({
    extensions: createDocEditorExtensions(initialAnchorData, { slash: specScopes ? slashController : undefined, blockSlash: blockSlashController, linkPicker: linkPickerController }),
    content: doc.content ?? "",
    onUpdate: ({ editor }) => {
      const markdown = (editor.storage as unknown as { markdown: MarkdownStorage }).markdown.getMarkdown();
      if (markdown === savedMarkdown.current) {
        setSelectionEmpty(editor.state.selection.empty);
        return;
      }
      savedMarkdown.current = markdown;
      lastTypedAt.current = Date.now();
      setCurrentContent(markdown);
      setSelectionEmpty(editor.state.selection.empty);
      debouncedSaveContent(markdown);
    },
    onSelectionUpdate: ({ editor }) => {
      setSelectionEmpty(editor.state.selection.empty);
    },
    editorProps: {
      handleDrop: () => false,
    },
  });

  // Must stay above every effect that dispatches a transaction (tiptap's own "create" event is deferred past them): it records the
  // markdown the doc was loaded with, before the first update can be emitted.
  useEffect(() => {
    if (editor && savedMarkdown.current === null) savedMarkdown.current = (editor.storage as unknown as { markdown: MarkdownStorage }).markdown.getMarkdown();
  }, [editor]);

  useEffect(() => { editor?.setEditable(!isRestoring, false); }, [editor, isRestoring]);

  /**
   * Put a server copy on screen. Silent by construction: emitUpdate:false, and savedMarkdown is reset to what the editor now serializes
   * (TrailingNode and normalization included), so the adopted text is never mistaken for a user edit, never saved, never bumps the
   * revision, and so cannot ping-pong with whoever wrote it.
   */
  const applyServerDoc = useCallback((incoming: Omit<RemoteDoc, "writer">) => {
    if (!editor) return;
    const markdown = incoming.content ?? "";
    if (markdown !== savedMarkdown.current) {
      const { from, to } = editor.state.selection;
      const scrollTop = scrollRef.current?.scrollTop;
      editor.commands.setContent(markdown, { emitUpdate: false });
      savedMarkdown.current = (editor.storage as unknown as { markdown: MarkdownStorage }).markdown.getMarkdown();
      const max = editor.state.doc.content.size;
      if (editor.isFocused) editor.commands.setTextSelection({ from: Math.min(from, max), to: Math.min(to, max) });
      if (scrollRef.current && scrollTop !== undefined) scrollRef.current.scrollTop = scrollTop;
      setCurrentContent(markdown);
    }
    // Only replace a title the user is not in the middle of editing.
    setTitle((current) => (current === lastSavedTitle.current ? incoming.title : current));
    lastSavedTitle.current = incoming.title;
    setIcon(incoming.icon ?? "");
    const metadata = JSON.stringify(incoming.metadata ?? null);
    if (metadata !== shownMetadata.current) {
      shownMetadata.current = metadata;
      setRestoredMetadata((incoming.metadata as DocMetadata | null) ?? null);
      setPropertiesVersion((value) => value + 1);
    }
    saveQueue.setRevision(incoming.revision);
  }, [editor, saveQueue]);

  const latestServerDoc = useRef<RemoteDoc | null>(null);
  const reconcileTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileServerDoc = useCallback(() => {
    if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
    reconcileTimer.current = null;
    const incoming = latestServerDoc.current;
    if (!editor || !incoming) return;
    // Our own saves (and anything older) come back through refresh carrying a revision we already held: nothing new.
    if (saveQueue.hasSeen(incoming.revision)) { setRemote(null); return; }
    // A save is on the wire: the refresh may simply be carrying its result. Judge again when it settles (onState).
    if (queueState.current === "saving") return;
    // Unsaved work of any kind (typed but not yet queued, in flight, queued, or parked after an error) is never overwritten.
    if (pendingContent.current !== null || saveQueue.pending()) { setRemote(incoming); return; }
    // Mid-sentence is not the moment to swap the text; look again shortly.
    if (isTypingNow(editor.isFocused, lastTypedAt.current, Date.now())) {
      reconcileTimer.current = setTimeout(() => reconcileRef.current(), TYPING_RECHECK_MS);
      return;
    }
    applyServerDoc(incoming);
    setRemote(null);
    setJustUpdated(true);
  }, [editor, saveQueue, applyServerDoc]);
  useEffect(() => { reconcileRef.current = reconcileServerDoc; }, [reconcileServerDoc]);

  // Every server render of the page hands us the doc again; only an unseen revision is news.
  const writerLabel = describeRemoteWriter(lastWriter);
  useEffect(() => {
    if (!doc.revision) return;
    latestServerDoc.current = { revision: doc.revision, content: doc.content, title: doc.title, icon: doc.icon, metadata: doc.metadata, writer: writerLabel };
    reconcileServerDoc();
  }, [doc.revision, doc.content, doc.title, doc.icon, doc.metadata, writerLabel, reconcileServerDoc]);
  useEffect(() => () => { if (reconcileTimer.current) clearTimeout(reconcileTimer.current); }, []);

  useEffect(() => {
    if (!justUpdated) return;
    const timer = setTimeout(() => setJustUpdated(false), UPDATED_INDICATOR_MS);
    return () => clearTimeout(timer);
  }, [justUpdated]);

  useLiveRefresh({ orgSlug, workspaceSlug, scope: `doc:${doc.id}`, paused: isRestoring });

  function handleReloadRemote() {
    if (!remote) return;
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = null;
    pendingContent.current = null;
    saveQueue.discard(remote.revision);
    setSaveStatus("idle");
    setSaveError(null);
    applyServerDoc(remote);
    setRemote(null);
    setJustUpdated(true);
  }

  function handleKeepMine() {
    if (!remote) return;
    // Re-base first (also replaces a parked conflicting save's stale token), then let a not-yet-queued draft join behind it.
    const rebased = saveQueue.rebase(remote.revision);
    flushContent();
    setSaveError(null);
    setRemote(null);
    void rebased.catch(() => {});
  }

  // Keep the highlight decorations in sync with the live comment set + focus.
  const openAnchorData = useMemo(() => toAnchorData(comments, taskCards), [comments, taskCards]);
  useEffect(() => {
    if (!editor) return;
    setCommentHighlights(editor, openAnchorData, activeCommentId);
  }, [editor, openAnchorData, activeCommentId]);

  // Which root comments can no longer be located in the current text → orphaned.
  const orphanedIds = useMemo(() => {
    const set = new Set<string>();
    if (!editor) return set;
    const { text } = projectDocText(editor.state.doc);
    for (const c of comments) {
      if (c.parentId === null && c.status === "OPEN" && c.anchorText) {
        if (!resolveCommentAnchor(text, c)) set.add(c.id);
      }
    }
    return set;
    // currentContent is included so this recomputes as the doc is edited.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, comments, currentContent]);

  const openCommentCount = useMemo(
    () => comments.filter((c) => c.parentId === null && c.status === "OPEN").length,
    [comments]
  );

  // Paste image from clipboard
  useEffect(() => {
    if (!editor) return;
    const editorEl = editor.view.dom as HTMLElement;

    async function handlePaste(e: ClipboardEvent) {
      const files = e.clipboardData?.files;
      if (!files || files.length === 0) return;
      const imageFile = Array.from(files).find((f) => f.type.startsWith("image/"));
      if (!imageFile) return;
      e.preventDefault();
      await uploadAndInsertImage(imageFile);
    }

    editorEl.addEventListener("paste", handlePaste);
    return () => editorEl.removeEventListener("paste", handlePaste);
  }, [editor]); // eslint-disable-line react-hooks/exhaustive-deps

  async function uploadAndInsertImage(file: File) {
    const form = new FormData();
    form.append("workspaceId", workspaceId);
    form.append("file", file);
    const res = await fetch("/api/docs/upload", { method: "POST", body: form });
    if (!res.ok) return;
    const { url } = await res.json();
    editor?.chain().focus().setImage({ src: url }).run();
  }

  async function handleSaveTitle() {
    if (title === lastSavedTitle.current) return;
    lastSavedTitle.current = title;
    await saveQueue.enqueue({ kind: "update", data: { title } }).catch(() => {});
  }

  async function handleSaveIcon(value: string) {
    setIcon(value);
    setShowIconInput(false);
    await saveQueue.enqueue({ kind: "update", data: { icon: value } }).catch(() => {});
  }

  function handleImageButtonClick() {
    fileInputRef.current?.click();
  }

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    await uploadAndInsertImage(file);
    e.target.value = "";
  }

  async function handleSaveVersion(label: string) {
    setIsSavingVersion(true);
    try {
      flushContent();
      await saveQueue.enqueue({ kind: "snapshot", label: label || undefined });
      setShowSaveVersionInput(false);
    } catch {
      // The queue retains the exact failed operation for the Retry button.
    } finally {
      setIsSavingVersion(false);
    }
  }

  function handleRestored(content: string | null, restoredTitle: string) {
    editor?.commands.setContent(content ?? "", { emitUpdate: false });
    setCurrentContent(content);
    setTitle(restoredTitle);
    lastSavedTitle.current = restoredTitle;
  }

  // ── Comment handlers ────────────────────────────────────────────────────────

  function handleStartComment(anchorRect: DOMRect | null = null) {
    if (!editor) return;
    const anchor = captureAnchor(editor);
    if (!anchor) return;
    commentAnchorRect.current = anchorRect;
    setPendingAnchor(anchor);
  }

  /** Apply a successful post: the comment, its task card, and the agent now counted as confirmed in this doc. */
  function applyPosted(result: Extract<Awaited<ReturnType<typeof addDocCommentWithTask>>, { ok: true }>) {
    setComments((prev) => [...prev, toItem(result.comment)]);
    const card = result.card;
    if (card) {
      setTaskCards((prev) => ({ ...prev, [result.comment.id]: card }));
      if (card.assignee?.type === "AGENT") {
        const agentId = card.assignee.id;
        setConfirmedAgentIds((prev) => (prev.includes(agentId) ? prev : [...prev, agentId]));
      }
    }
  }

  async function postComment(payload: ComposerPayload, extra: { parentId?: string; anchor?: PendingAnchor }): Promise<ComposerResult> {
    const result = await addDocCommentWithTask(
      {
        docId: doc.id,
        body: payload.body,
        parentId: extra.parentId ?? null,
        ...(extra.anchor
          ? {
              anchorText: extra.anchor.anchorText,
              anchorStart: extra.anchor.anchorStart,
              anchorEnd: extra.anchor.anchorEnd,
              anchorPrefix: extra.anchor.anchorPrefix,
              anchorSuffix: extra.anchor.anchorSuffix,
            }
          : {}),
        task: payload.task,
        assignee: payload.assignee,
        agentScopeConfirmed: payload.agentScopeConfirmed,
      },
      revalidatePathStr
    );
    if (!result.ok) return { ok: false, error: result.error, message: result.message ?? "Could not post the comment." };
    applyPosted(result);
    // The comment mentioned a cloud agent on a new task: say whether its run started, was already going, or did not start and why.
    announceAgentRun(result.agentRun);
    return { ok: true };
  }

  async function handleSubmitComment(payload: ComposerPayload): Promise<ComposerResult> {
    if (!pendingAnchor) return { ok: false, error: "NO_ANCHOR", message: "Select text to comment on." };
    const result = await postComment(payload, { anchor: pendingAnchor });
    if (result.ok) {
      setPendingAnchor(null);
      setActiveDocPanel("comments");
    }
    return result;
  }

  function handleAddReply(parentId: string, payload: ComposerPayload): Promise<ComposerResult> {
    return postComment(payload, { parentId });
  }

  async function handleResolve(commentId: string, resolved: boolean) {
    const updated = await resolveDocComment(commentId, resolved, revalidatePathStr);
    setComments((prev) =>
      prev.map((c) => (c.id === commentId ? { ...c, status: updated.status } : c))
    );
    if (resolved && activeCommentId === commentId) setActiveCommentId(null);
  }

  async function handleDeleteComment(commentId: string) {
    await deleteDocComment(commentId, revalidatePathStr);
    setComments((prev) => prev.filter((c) => c.id !== commentId && c.parentId !== commentId));
    setTaskCards((prev) => {
      const removed = new Set([commentId, ...comments.filter((c) => c.parentId === commentId).map((c) => c.id)]);
      return Object.fromEntries(Object.entries(prev).filter(([id]) => !removed.has(id)));
    });
    if (activeCommentId === commentId) setActiveCommentId(null);
  }

  function handleFocusComment(commentId: string) {
    if (!editor) return;
    const comment = comments.find((c) => c.id === commentId);
    if (!comment?.anchorText) return;
    const { text, posAt } = projectDocText(editor.state.doc);
    const range = resolveCommentAnchor(text, comment);
    if (!range) return;
    const from = posAt[range.from];
    const lastIndex = range.to - 1;
    const to =
      lastIndex >= 0 && lastIndex < posAt.length
        ? posAt[lastIndex] + 1
        : (posAt[posAt.length - 1] ?? 0) + 1;
    if (from == null || to == null) return;
    editor.chain().focus().setTextSelection({ from, to }).scrollIntoView().run();
    setActiveCommentId(commentId);
  }

  useEffect(() => {
    if (!editor || !initialFocusedCommentId || didScrollInitialCommentRef.current) return;
    didScrollInitialCommentRef.current = true;
    const hit = comments.find((c) => c.id === initialFocusedCommentId);
    const rootId = hit ? (hit.parentId ?? hit.id) : null;
    const root = rootId ? comments.find((c) => c.id === rootId) : null;
    if (!root?.anchorText) return;
    const { text, posAt } = projectDocText(editor.state.doc);
    const range = resolveCommentAnchor(text, root);
    if (!range) return;
    const from = posAt[range.from];
    const lastIndex = range.to - 1;
    const to =
      lastIndex >= 0 && lastIndex < posAt.length
        ? posAt[lastIndex] + 1
        : (posAt[posAt.length - 1] ?? 0) + 1;
    if (from != null && to != null) {
      editor.chain().setTextSelection({ from, to }).scrollIntoView().run();
    }
  }, [editor, initialFocusedCommentId, comments]);


  if (!editor) return null;

  return (
    <div className="flex h-full min-h-0 min-w-0">
      <div data-slot="doc-editor-column" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Quiet page header: the library on the left, then save state and the page-level actions. */}
      <div className={cn(DOC_COLUMN, "flex min-h-12 items-center justify-between gap-2 px-4 pt-3 sm:px-8")}>
        <DocsLibraryButton />
        <div className="flex min-w-0 items-center justify-end gap-0.5">
          <div data-testid="doc-save-status" data-state={saveStatus} aria-live="polite" className="mr-1 flex min-h-7 items-center justify-end">
            {saveStatus === "saving" && <span className="text-xs text-text-subtle">Saving…</span>}
            {saveStatus === "saved" && savedVisible && <span className="text-xs text-text-subtle">Saved</span>}
            {justUpdated && !remote && <UpdatedJustNow />}
            {saveError && !remote && <span role="alert" className="text-xs text-status-danger">{saveError} <button type="button" className="underline" onClick={() => { void saveQueue.retry(); }}>Retry save</button></span>}
          </div>
          {publishAction}
          {/* Open comments sidebar */}
          <ToolbarButton onClick={() => setActiveDocPanel("comments")} title="Comments" quiet>
            <span className="relative flex items-center justify-center">
              <MessageSquare className="w-4 h-4" />
              {openCommentCount > 0 && (
                <span className="absolute -top-1.5 -right-1.5 min-w-3.5 h-3.5 px-0.5 flex items-center justify-center rounded-full text-[9px] font-semibold bg-status-info-surface text-status-info">
                  {openCommentCount}
                </span>
              )}
            </span>
          </ToolbarButton>
          <ToolbarButton onClick={() => setActiveDocPanel("history")} title="Version history" quiet>
            <History className="w-4 h-4" />
          </ToolbarButton>
          <div className="relative shrink-0">
            <ToolbarButton onClick={() => setShowSaveVersionInput((v) => !v)} title="Save named version" quiet>
              <BookmarkPlus className="w-4 h-4" />
            </ToolbarButton>
            {showSaveVersionInput && (
              <div className="absolute right-0 z-20 mt-1 p-2 bg-surface-card border border-border-default rounded-lg shadow-md flex items-center gap-1.5">
                <input
                  type="text"
                  autoFocus
                  placeholder="Label (optional)"
                  className="w-40 text-sm border border-border-default rounded px-2 py-1 outline-none focus:ring-1 focus:ring-border-focus"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleSaveVersion(e.currentTarget.value);
                    if (e.key === "Escape") setShowSaveVersionInput(false);
                  }}
                  disabled={isSavingVersion}
                />
              </div>
            )}
          </div>
          {(followAction || decisionAction) && <div className="flex shrink-0 items-center gap-1.5 pl-1.5">{followAction}{decisionAction}</div>}
        </div>
      </div>
      {remote && <RemoteUpdateBanner writer={remote.writer} onReload={handleReloadRemote} onKeepMine={handleKeepMine} />}


      {/* Compact toolbar: only on touch and narrow screens, where there is no hover and the native selection UI takes over. Desktop
          formats through the selection bubble and the "/" menu. */}
      {compact && (
      <div className="sticky top-0 z-10 border-y border-border-default bg-surface-panel/90 backdrop-blur-sm">
        <div className={cn(DOC_COLUMN, "flex items-center gap-1 px-4 py-1.5 sm:px-8")}>
        {/* Buttons scroll horizontally on narrow screens instead of wrapping to a second row (which used to eat viewport height) or
            shrinking to the point of being unreadable/untappable. */}
        <div className="flex flex-1 min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleBold().run()}
          isActive={editor.isActive("bold")}
          title="Bold"
        >
          <Bold className="w-4 h-4" />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleItalic().run()}
          isActive={editor.isActive("italic")}
          title="Italic"
        >
          <Italic className="w-4 h-4" />
        </ToolbarButton>
        <div className="w-px h-5 bg-border-default mx-1 shrink-0" />
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
          isActive={editor.isActive("heading", { level: 1 })}
          title="Heading 1"
        >
          <Heading1 className="w-4 h-4" />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
          isActive={editor.isActive("heading", { level: 2 })}
          title="Heading 2"
        >
          <Heading2 className="w-4 h-4" />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
          isActive={editor.isActive("heading", { level: 3 })}
          title="Heading 3"
        >
          <Heading3 className="w-4 h-4" />
        </ToolbarButton>
        <div className="w-px h-5 bg-border-default mx-1 shrink-0" />
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleBulletList().run()}
          isActive={editor.isActive("bulletList")}
          title="Bullet list"
        >
          <List className="w-4 h-4" />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
          isActive={editor.isActive("orderedList")}
          title="Ordered list"
        >
          <ListOrdered className="w-4 h-4" />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleCodeBlock().run()}
          isActive={editor.isActive("codeBlock")}
          title="Code block"
        >
          <Code2 className="w-4 h-4" />
        </ToolbarButton>
        <div className="w-px h-5 bg-border-default mx-1 shrink-0" />
        <ToolbarButton onClick={handleImageButtonClick} title="Add image">
          <ImageIcon className="w-4 h-4" />
        </ToolbarButton>
        </div>
        {/* Comment on the current selection (outside the scroll strip so it is never clipped). */}
        <div className="w-px h-5 bg-border-default mx-1 shrink-0" />
        <div className="relative shrink-0">
          <ToolbarButton
            onClick={(event) => handleStartComment(event?.currentTarget.getBoundingClientRect() ?? null)}
            disabled={selectionEmpty}
            title={selectionEmpty ? "Select text to comment" : "Comment on selection"}
          >
            <MessageSquarePlus className="w-4 h-4" />
          </ToolbarButton>
        </div>
        </div>
      </div>
      )}

      {pendingAnchor && (
        <PortalToBody>
          <div
            ref={popoverRef}
            className="fixed z-[45] flex flex-col p-3 bg-surface-card border border-border-default rounded-lg shadow-md"
            data-testid="new-comment-popover"
            onKeyDown={(e) => {
              if (e.key === "Escape") setPendingAnchor(null);
            }}
          >
            <DocCommentComposer
              options={mentionOptions}
              confirmedAgentIds={confirmedAgentIds}
              docTitle={title}
              anchorText={pendingAnchor.anchorText}
              placeholder="Add a comment…"
              ariaLabel="Comment"
              idleLabel="Comment"
              autoFocus
              onSubmit={handleSubmitComment}
              onCancel={() => setPendingAnchor(null)}
            />
          </div>
        </PortalToBody>
      )}

      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Editor */}
      <div ref={setScrollNode} className="flex-1 overflow-y-auto overflow-x-hidden">
        {/* Icon above a large serif title */}
        <div className={cn(DOC_COLUMN, "px-8 pt-8 pb-3 sm:pt-14")}>
          {/* Icon picker */}
          <div className="relative mb-3 shrink-0">
            <button
              disabled={isRestoring}
              onClick={() => setShowIconInput((v) => !v)}
              className="text-4xl leading-none hover:opacity-70 transition-opacity"
              title="Set icon"
            >
              {icon || "📄"}
            </button>
            {showIconInput && (
              <div className="absolute z-10 mt-1 p-2 bg-surface-panel border border-border-default rounded-lg shadow-md">
                <input
                  type="text"
                  autoFocus
                  defaultValue={icon}
                  placeholder="Paste emoji…"
                  className="w-32 text-sm border border-border-default rounded px-2 py-1 outline-none focus:ring-1 focus:ring-ring/50"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleSaveIcon(e.currentTarget.value);
                    if (e.key === "Escape") setShowIconInput(false);
                  }}
                  onBlur={(e) => handleSaveIcon(e.currentTarget.value)}
                />
              </div>
            )}
          </div>

          {/* Title: grows with its text so a long title wraps instead of clipping. */}
          <textarea
            ref={titleRef}
            rows={1}
            disabled={isRestoring}
            value={title}
            onChange={(e) => setTitle(e.target.value.replace(/\n/g, " "))}
            onBlur={handleSaveTitle}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                editor.commands.focus("start");
              }
            }}
            placeholder="Untitled"
            aria-label="Title"
            className="block w-full resize-none overflow-hidden [field-sizing:content] border-none bg-transparent p-0 font-[family-name:var(--font-source-serif)] text-[2.25rem] font-semibold leading-[1.1] tracking-[-0.03em] text-text-primary outline-none placeholder:text-text-disabled sm:text-[3.1rem] [text-wrap:balance]"
          />
        </div>
      <div className={cn(DOC_COLUMN, "px-8 py-6")}>
        {specHeader}
        {/* Properties — scrolls with the content instead of pinning the viewport */}
        <DocProperties
          key={propertiesVersion}
          disabled={isRestoring}
          onSave={(metadata) => saveQueue.enqueue({ kind: "update", data: { metadata } })}
          kind={docKind}
          readOnly={readOnly}
          onKindChange={(next) => {
            setDocKind(next);
            return saveQueue.enqueue({ kind: "update", data: { kind: next } });
          }}
          docId={doc.id}
          initialMetadata={restoredMetadata === undefined ? (doc.metadata as DocMetadata | null) ?? null : restoredMetadata}
          revalidatePathStr={revalidatePathStr}
        />

        {/* Linked tasks — same collapsible affordance as Properties above:
            reference/action material you open on demand rather than
            consuming editor space until asked for. */}
        <div className="mb-4">
          <button
            onClick={() => setTasksOpen((v) => !v)}
            className="flex items-center gap-1.5 text-xs font-medium text-text-subtle hover:text-text-secondary transition-colors"
          >
            {tasksOpen ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
            Linked tasks
            {linkedTasksBundle.deliveryTasks.length > 0 && !tasksOpen && (
              <span className="font-normal">
                ({linkedTasksBundle.deliveryTasks.length})
              </span>
            )}
          </button>

          {tasksOpen && (
            <div className="mt-2 ml-0.5">
              <LinkedTasksSection
                linkedType="DOC"
                linkedId={doc.id}
                orgSlug={orgSlug}
                workspaceSlug={workspaceSlug}
                revalidatePathStr={revalidatePathStr}
                tasks={linkedTasksBundle.deliveryTasks}
                linkableTasks={linkedTasksBundle.linkableTasks}
                members={linkedTasksBundle.members}
                onChanged={refreshLinkedTasks}
              />
            </div>
          )}
        </div>

        <DocEmbedCardsProvider resolve={resolveEmbeds} editing={embedEditing}>
          <div ref={contentRef} className="relative">
            <EditorContent editor={editor} className="doc-prose prose-custom min-h-[400px]" />
            {!compact && !readOnly ? <DocBlockHandle editor={editor} containerRef={contentRef} /> : null}
          </div>
        </DocEmbedCardsProvider>
        {!compact && !readOnly && scrollEl ? (
          <DocBubbleMenu editor={editor} scrollTarget={scrollEl} suppressed={pendingAnchor !== null} onComment={handleStartComment} />
        ) : null}
        <BlockSlashMenu editor={editor} controller={blockSlashController} onPickImage={handleImageButtonClick} enabled={blockSlashEnabled} />
        {!readOnly ? <CompassLinkPickerMenu editor={editor} controller={linkPickerController} orgSlug={orgSlug} workspaceSlug={workspaceSlug} /> : null}
        {specScopes && !readOnly ? <SpecSlashMenu editor={editor} controller={slashController} scopes={specScopes} creators={creators} /> : null}
      </div>
      </div>

      </div>
      <DocVersionHistoryPanel
        restore={async (versionId, content) => {
          if (pendingContent.current !== null || saveQueue.pending()) throw new Error("Save your current changes before restoring.");
          let restoredTitle = title;
          await saveQueue.enqueue({ kind: "restore", versionId, onDone: (result) => {
            restoredTitle = result.title;
            handleRestored(content, result.title);
            setIcon(result.icon ?? "");
            setRestoredMetadata(result.metadata as DocMetadata | null);
            setPropertiesVersion(value => value + 1);
          } });
          return { title: restoredTitle };
        }}
        open={activeDocPanel === "history"}
        onOpenChange={(open) => setActiveDocPanel((current) => open ? "history" : current === "history" ? null : current)}
        initialPin={initialHistoryPin}
        currentTitle={title}
        currentContent={currentContent}
        versions={versions}
        revalidatePathStr={revalidatePathStr}
        onRestored={handleRestored}
      />

      <DocCommentsSidebar
        open={activeDocPanel === "comments"}
        onOpenChange={(open) => setActiveDocPanel((current) => open ? "comments" : current === "comments" ? null : current)}
        initialPin={initialCommentsPin}
        comments={comments}
        orphanedIds={orphanedIds}
        onAddReply={handleAddReply}
        mentionOptions={mentionOptions}
        confirmedAgentIds={confirmedAgentIds}
        docTitle={title}
        taskCards={taskCards}
        taskHrefBase={`/${orgSlug}/${workspaceSlug}/tasks`}
        focusedCommentId={initialFocusedCommentId}
        onResolve={handleResolve}
        onDelete={handleDeleteComment}
        onFocusComment={handleFocusComment}
      />
    </div>
  );
}

const COMPACT_QUERY = "(max-width: 767px), (pointer: coarse)";

/**
 * True on touch devices and narrow viewports, which have no hover and a native selection UI of their own: the editor shows a compact
 * toolbar there, and the selection bubble and block handle (both pointer-driven) stay off. Server and first render say false.
 */
function useCompactEditing(): boolean {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
      const query = window.matchMedia(COMPACT_QUERY);
      query.addEventListener("change", notify);
      return () => query.removeEventListener("change", notify);
    },
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(COMPACT_QUERY).matches,
    () => false,
  );
}

/** Render children into document.body so fixed positioning is always relative to the viewport. */
function PortalToBody({ children }: { children: React.ReactNode }) {
  return createPortal(children, document.body);
}

/** Map open, anchored root comments to the minimal data the highlighter needs. */
function toAnchorData(comments: DocCommentItem[], taskCards: Record<string, CommentTaskCardData>): CommentAnchorData[] {
  return comments
    .filter((c) => c.parentId === null && c.status === "OPEN" && c.anchorText)
    .map((c) => {
      // A pin covers the root's own task and any task made from a reply in its thread.
      const threadCards = comments
        .filter((t) => t.id === c.id || t.parentId === c.id)
        .flatMap((t) => (taskCards[t.id] ? [taskCards[t.id]] : []));
      return {
        id: c.id,
        anchorText: c.anchorText,
        anchorStart: c.anchorStart,
        anchorEnd: c.anchorEnd,
        anchorPrefix: c.anchorPrefix,
        anchorSuffix: c.anchorSuffix,
        taskPin: pinKind(threadCards),
      };
    });
}

/** Normalise a server-action DocComment result into the client item shape. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toItem(c: any): DocCommentItem {
  return {
    id: c.id,
    parentId: c.parentId ?? null,
    body: c.body,
    status: c.status,
    anchorText: c.anchorText ?? null,
    anchorStart: c.anchorStart ?? null,
    anchorEnd: c.anchorEnd ?? null,
    anchorPrefix: c.anchorPrefix ?? null,
    anchorSuffix: c.anchorSuffix ?? null,
    authorName: c.authorName,
    authorType: c.authorType,
    createdAt: c.createdAt instanceof Date ? c.createdAt : new Date(c.createdAt),
  };
}

function ToolbarButton({
  children,
  onClick,
  isActive,
  title,
  disabled,
  quiet,
}: {
  children: React.ReactNode;
  onClick: (event?: React.MouseEvent<HTMLButtonElement>) => void;
  isActive?: boolean;
  title?: string;
  disabled?: boolean;
  /** Page-level header actions: subtler at rest so the page, not the chrome, holds the eye. */
  quiet?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      className={cn(
        "w-7 h-7 shrink-0 flex items-center justify-center rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed",
        isActive
          ? "bg-primary/10 text-primary"
          : quiet
            ? "text-text-subtle hover:bg-surface-inset hover:text-text-primary"
            : "text-text-secondary hover:bg-surface-inset hover:text-text-primary"
      )}
    >
      {children}
    </button>
  );
}
