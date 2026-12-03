"use client";

/**
 * Shared building blocks for the entity detail panels, so all eight read as
 * one consistent surface instead of drifting. A generic fetch hook plus a
 * handful of layout primitives (section, field, relation row) — each panel
 * body is then mostly a declarative arrangement of these.
 */
import { announceRoadmapSync } from "@/lib/ui/roadmap-sync-toast";
import { announceAgentRun } from "@/lib/ui/agent-run-toast";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { ChevronRightIcon, UnlinkIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MarkdownContent } from "@/components/markdown-content";
import { MarkdownDescriptionEditor } from "@/components/markdown-description-editor";
import { Separator } from "@/components/ui/separator";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  panelSectionStateKey,
  readPanelSectionState,
  writePanelSectionOpen,
} from "@/lib/panel-section-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { usePanelContext, type EntityPanelType } from "./panel-context";
import { humanizeFieldKey } from "@/lib/selection-context";

/** The context an editable control needs to persist a change. */
export type EditContext = {
  type: EntityPanelType;
  id: string;
  orgSlug: string;
  workspaceSlug: string;
  /** Replace the panel's data with the server's returned entity. */
  onSaved: (data: unknown) => void;
};

/**
 * Fetch one entity's detail from the scoped panel API. Returns the unwrapped
 * `data` (the API returns `{ type, data }`), an `error` flag, and a `refresh`
 * for post-mutation reloads.
 */
export function useEntityDetail<T>(
  type: EntityPanelType,
  id: string,
  orgSlug: string,
  workspaceSlug: string
) {
  const [data, setData] = useState<T | null>(null);
  const [displayId, setDisplayId] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const generation = useRef(0);

  // Refetch without clearing the current data — for post-mutation reloads that
  // shouldn't flash the skeleton.
  const refresh = useCallback(() => {
    const requestGeneration = ++generation.current;
    return fetch(
      `/api/panels/entity/${type}/${id}?orgSlug=${orgSlug}&workspaceSlug=${workspaceSlug}`
    )
      .then((r) => {
        if (!r.ok) throw new Error("fetch failed");
        return r.json();
      })
      .then((res) => {
        if (requestGeneration !== generation.current) return;
        setData(res.data as T);
        setDisplayId(typeof res.displayId === "string" ? res.displayId : null);
        setError(false);
      })
      .catch(() => { if (requestGeneration === generation.current) setError(true); });
  }, [type, id, orgSlug, workspaceSlug]);

  useEffect(() => {
    // Reset to the loading skeleton when the entity changes, then load. Same
    // pattern as the existing opportunity/experiment panels.
    setData(null);
    setDisplayId(null);
    setError(false);
    refresh();
    return () => { generation.current += 1; };
  }, [refresh]);

  // Replace the panel's data in place — used by inline edits to reflect the
  // server's returned entity without a full reload/skeleton flash.
  const mutate = useCallback((next: SetStateAction<T | null>) => {
    // A saved edit supersedes any reads already in flight. Preserve React's
    // functional-updater contract for existing hook consumers.
    generation.current += 1;
    setData(next);
    setError(false);
  }, []);
  return { data, error, refresh, mutate, displayId };
}

/**
 * PATCH a single editable field on an entity. Resolves to the refreshed
 * `{ type, data }` on success, or throws on a validation/permission failure so
 * the caller can revert its optimistic update.
 */
export async function patchEntityField(
  type: EntityPanelType,
  id: string,
  orgSlug: string,
  workspaceSlug: string,
  field: string,
  value: unknown
): Promise<{ type: string; data: unknown }> {
  const res = await fetch(
    `/api/panels/entity/${type}/${id}?orgSlug=${orgSlug}&workspaceSlug=${workspaceSlug}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ field, value }),
    }
  );
  if (!res.ok) throw new Error("save failed");
  const json = await res.json();
  announceRoadmapSync(json?.roadmapSync);
  announceAgentRun(json?.agentRun);
  return json;
}

export function PanelSkeleton() {
  return (
    <div className="flex flex-col gap-4 px-5 pt-2 animate-pulse">
      <div className="h-4 w-2/3 rounded bg-muted" />
      <div className="h-3 w-full rounded bg-muted" />
      <div className="h-3 w-5/6 rounded bg-muted" />
      <div className="h-3 w-4/6 rounded bg-muted" />
    </div>
  );
}

export function PanelError({ label }: { label: string }) {
  return (
    <div className="flex items-center justify-center h-40 text-sm text-muted-foreground">
      Could not load {label}.
    </div>
  );
}

export function PanelContainer({
  children,
  entity,
}: {
  children: React.ReactNode;
  /** Names the entity this panel shows, for the Cmd+K selection pill (lib/selection-context.ts). */
  entity?: { type: EntityPanelType; id: string; title?: string };
}) {
  return (
    <div
      className="flex flex-col gap-5 px-5 pb-8 overflow-y-auto"
      data-ctx-entity-type={entity?.type}
      data-ctx-entity-id={entity?.id}
      data-ctx-entity-title={entity?.title}
    >
      {children}
    </div>
  );
}

const LABEL_CLASS =
  "text-xs font-semibold uppercase tracking-wider text-muted-foreground";

/**
 * Title block: a status control above the entity title. Read-only by default;
 * pass `edit` to make the title inline-editable, and `statusEdit` to turn the
 * status badge into a persist-on-change dropdown (for entities whose header
 * badge IS their editable enum). `status` is the read-only display used when
 * `statusEdit` is absent.
 */
export function PanelTitle({
  title,
  displayId,
  status,
  edit,
  statusEdit,
}: {
  title: string;
  /** `TASK-12`, from useEntityDetail; absent until the row is numbered. */
  displayId?: string | null;
  status?: { value?: string; label: string; className?: string };
  edit?: EditContext;
  statusEdit?: {
    field: string;
    options: readonly string[];
    map: Record<string, StatusOption>;
  };
}) {
  return (
    <div className="flex flex-col gap-2 items-start">
      {displayId && <span className="font-mono text-xs text-muted-foreground" data-testid="display-id">{displayId}</span>}
      {edit && statusEdit && status?.value ? (
        <StatusSelect
          value={status.value}
          field={statusEdit.field}
          options={statusEdit.options}
          map={statusEdit.map}
          edit={edit}
        />
      ) : (
        status && (
          <Badge className={status.className ?? "bg-surface-inset text-text-secondary"}>
            {status.label}
          </Badge>
        )
      )}
      {edit ? (
        <EditableText
          value={title}
          field="title"
          edit={edit}
          className="text-base font-semibold leading-snug w-full"
        />
      ) : (
        <h2 className="text-base font-semibold leading-snug">{title}</h2>
      )}
    </div>
  );
}

/**
 * A labelled section, optionally with a count next to the label.
 *
 * Non-collapsible by default: every panel that has not opted in renders
 * exactly the markup it always did. Pass `collapsible` (plus the owning
 * `panelType`) to turn the label row into a disclosure trigger. `defaultOpen`
 * is the first-visit state only — once a reader toggles a section, the stored
 * preference wins on every later visit. The per-type open/closed policy lives
 * at the composition sites, not here.
 */
/**
 * Lets a Section's children put icon actions in its title row. The Section renders its slot only once something asks for
 * it (`request`), so a Section with no actions keeps exactly the markup it always had. `undefined` outside a Section.
 */
type SectionSlot = { node: HTMLElement | null; request: () => void };
const SectionSlotContext = createContext<SectionSlot | undefined>(undefined);

/**
 * Puts small icon actions (see SectionIconButton) in the title row of the Section they are rendered inside, right-aligned
 * beside the label, instead of on a row of their own below the content. Outside a Section they render as a short
 * right-aligned row, so a component can use this wherever it is mounted.
 */
export function SectionActions({ children }: { children: ReactNode }) {
  const slot = useContext(SectionSlotContext);
  const request = slot?.request;
  useLayoutEffect(() => {
    request?.();
  }, [request]);
  if (!slot) return <div className="flex items-center justify-end gap-0.5">{children}</div>;
  return slot.node ? createPortal(children, slot.node) : null;
}

/** An icon-only action for a Section's title row. The label names it for assistive tech and is the hover title. */
export function SectionIconButton({
  label,
  children,
  ...props
}: { label: string; children: ReactNode } & Omit<React.ComponentProps<typeof Button>, "aria-label" | "title" | "size" | "variant">) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      title={label}
      className="text-muted-foreground hover:text-foreground max-sm:size-11"
      {...props}
    >
      {children}
    </Button>
  );
}

export function Section({
  label,
  count,
  collapsible = false,
  defaultOpen = false,
  panelType,
  empty = false,
  testId,
  children,
}: {
  label: string;
  count?: number;
  /** data-testid on the section's body wrapper, so a test can address the title row (and its actions) with the content. */
  testId?: string;
  collapsible?: boolean;
  defaultOpen?: boolean;
  /** Namespaces the persisted state; required when `collapsible`. */
  panelType?: EntityPanelType;
  /** Nothing to show and nothing to do — renders shut with a dead trigger. */
  empty?: boolean;
  children: React.ReactNode;
}) {
  const storageKey = panelSectionStateKey(panelType ?? "panel", label);

  // Resolved while rendering, not in an effect, so the first paint is already
  // correct — see the note in lib/panel-section-state.ts.
  const [open, setOpen] = useState(() =>
    collapsible ? readPanelSectionState()[storageKey] ?? defaultOpen : true
  );

  const labelContent = (
    <>
      {label}
      {typeof count === "number" && count > 0 && (
        <span className="normal-case font-normal"> ({count})</span>
      )}
    </>
  );

  const [wantsSlot, setWantsSlot] = useState(false);
  const [slotNode, setSlotNode] = useState<HTMLElement | null>(null);
  const request = useCallback(() => setWantsSlot(true), []);
  const slot = useMemo<SectionSlot>(() => ({ node: slotNode, request }), [slotNode, request]);
  const slotElement = <div ref={setSlotNode} className="flex shrink-0 items-center gap-0.5" />;

  if (!collapsible) {
    return (
      <>
        <Separator />
        <div className="flex flex-col gap-2" data-testid={testId}>
          {wantsSlot ? (
            <div className="flex items-center justify-between gap-2">
              <p className={LABEL_CLASS}>{labelContent}</p>
              {slotElement}
            </div>
          ) : (
            <p className={LABEL_CLASS}>{labelContent}</p>
          )}
          <SectionSlotContext.Provider value={slot}>{children}</SectionSlotContext.Provider>
        </div>
      </>
    );
  }

  const trigger = (
    <CollapsibleTrigger
      /* Base UI marks a disabled disclosure with data-disabled (and keeps
         it focusable) rather than setting the native disabled attribute,
         so the dimmed state keys off that. */
      className={`${LABEL_CLASS} flex ${wantsSlot ? "min-w-0 flex-1" : "w-full"} items-center gap-1.5 text-left transition-colors hover:text-foreground data-disabled:cursor-default data-disabled:opacity-50 data-disabled:hover:text-muted-foreground`}
    >
      <ChevronRightIcon className="size-3 shrink-0 transition-transform group-data-open:rotate-90" />
      <span>{labelContent}</span>
    </CollapsibleTrigger>
  );

  return (
    <>
      <Separator />
      <Collapsible
        className="group flex flex-col gap-2"
        data-testid={testId}
        open={empty ? false : open}
        disabled={empty}
        onOpenChange={(next) => {
          setOpen(next);
          writePanelSectionOpen(storageKey, next);
        }}
      >
        {wantsSlot ? (
          <div className="flex items-center justify-between gap-2">
            {trigger}
            {/* Outside the trigger: a button cannot contain buttons. */}
            {slotElement}
          </div>
        ) : (
          trigger
        )}
        <SectionSlotContext.Provider value={slot}>
          <CollapsibleContent>{children}</CollapsibleContent>
        </SectionSlotContext.Provider>
      </Collapsible>
    </>
  );
}

/** A simple label → value field (no separator; use inside a Section or block). */
export function Field({
  label,
  children,
  layout = "stacked",
}: {
  label: string;
  children: React.ReactNode;
  layout?: "stacked" | "row";
}) {
  return (
    <div className={layout === "row" ? "grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] items-start gap-3 py-1.5" : "flex flex-col gap-1"}>
      <p className={layout === "row" ? "text-xs font-medium text-muted-foreground pt-1" : LABEL_CLASS}>{label}</p>
      <div className={`${layout === "row" ? "min-w-0 break-words " : ""}text-sm text-foreground/90 leading-relaxed whitespace-pre-wrap`}>
        {children}
      </div>
    </div>
  );
}

export type RelationItem = {
  type: EntityPanelType;
  id: string;
  title: string;
  badge?: { label: string; className?: string };
  /** Replaces `badge` when a row needs its own status component (e.g. a coloured StatusBadge). */
  badgeNode?: ReactNode;
  /** A second, muted line under the title (priority, assignee). Pass separate elements so each stays findable. */
  meta?: ReactNode;
};

/**
 * A clickable list of related entities. Clicking a row opens that entity's
 * own panel (a hop that also updates the URL), which is how you navigate the
 * OST tree from within the panel.
 */
export function RelationList({
  items,
  empty,
  onRemove,
  removeDisabled,
  listLabel,
}: {
  items: RelationItem[];
  /** Shown when there are no items; leave out to render nothing (the section header already says it is empty). */
  empty?: string;
  /** Names the list for assistive tech (list and listitem roles). Only applies with `onRemove`, where each row has its own wrapper. */
  listLabel?: string;
  /** When given, each row gets an icon Unlink button beside it (a sibling of the row button, never nested in it). */
  onRemove?: (item: RelationItem) => void;
  removeDisabled?: boolean;
}) {
  const { openPanel } = usePanelContext();
  if (items.length === 0) {
    return empty ? <p className="text-sm text-muted-foreground">{empty}</p> : null;
  }
  return (
    <div className="flex flex-col gap-1" role={onRemove && listLabel ? "list" : undefined} aria-label={onRemove && listLabel ? listLabel : undefined}>
      {items.map((item) => {
        const row = (
        <button
          key={onRemove ? undefined : `${item.type}:${item.id}`}
          type="button"
          onClick={() => openPanel(item.type, item.id)}
          /* items-start, not items-center: relation titles routinely wrap to
             two or three lines at panel width, and centering left the badge
             and chevron floating against the middle of the text block. */
          className={`group flex items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted transition-colors ${onRemove ? "min-w-0 flex-1" : "-mx-2"}`}
        >
          {item.badgeNode ? <span className="shrink-0">{item.badgeNode}</span> : item.badge && (
            <Badge
              className={`${item.badge.className ?? "bg-surface-inset text-text-secondary"} shrink-0 text-xs`}
            >
              {item.badge.label}
            </Badge>
          )}
          {/* min-w-0 so a long title wraps inside the flex row instead of
              forcing the row wider than the panel. */}
          {item.meta ? (
            <span className="min-w-0 flex-1">
              <span className="block text-sm leading-snug">{item.title}</span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">{item.meta}</span>
            </span>
          ) : (
            <span className="min-w-0 flex-1 text-sm leading-snug">{item.title}</span>
          )}
          <ChevronRightIcon className="size-4 text-muted-foreground/40 group-hover:text-muted-foreground shrink-0" />
        </button>
        );
        if (!onRemove) return row;
        return (
          <div key={`${item.type}:${item.id}`} role={listLabel ? "listitem" : undefined} className="-ml-2 flex items-start gap-1">
            {row}
            <Button type="button" size="icon-xs" variant="ghost" className="mt-1 shrink-0 text-muted-foreground hover:text-foreground max-sm:size-11" disabled={removeDisabled} aria-label={`Unlink ${item.title}`} title="Unlink" onClick={() => onRemove(item)}>
              <UnlinkIcon />
            </Button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Inline-editable text — a title (single line) or description (multi-line).
 * Compact fields save on Enter/blur. Descriptions own an explicit Save/Cancel
 * transaction and preserve a rejected draft for retry.
 */
export function EditableText(props: EditableTextProps) {
  // `display: contents` + data attributes only: tells the Cmd+K selection pill
  // which entity and field a selection came from (lib/selection-context.ts)
  // without adding a box or touching editing behaviour.
  return (
    <span
      className="contents"
      data-ctx-entity-type={props.edit.type}
      data-ctx-entity-id={props.edit.id}
      data-ctx-field={humanizeFieldKey(props.field)}
    >
      <EditableTextBody {...props} />
    </span>
  );
}

type EditableTextProps = {
  value: string | null;
  field: string;
  edit: EditContext;
  multiline?: boolean;
  placeholder?: string;
  className?: string;
  /** "number" renders a numeric input and sends a parsed number (or null) to
   * the server instead of a raw string — used by task story points. The
   * other 8 panels never pass this, so they're unaffected. */
  type?: "text" | "number";
};

function EditableTextBody({
  value,
  field,
  edit,
  multiline,
  placeholder,
  className,
  type = "text",
}: {
  value: string | null;
  field: string;
  edit: EditContext;
  multiline?: boolean;
  placeholder?: string;
  className?: string;
  /** "number" renders a numeric input and sends a parsed number (or null) to
   * the server instead of a raw string — used by task story points. The
   * other 8 panels never pass this, so they're unaffected. */
  type?: "text" | "number";
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  // A rejected save used to vanish silently (the field just snapped back).
  // Show why, inline, until the next edit attempt.
  const [saveError, setSaveError] = useState<string | null>(null);
  // Uncontrolled input read via ref: commit takes the field's *actual* value
  // at commit time rather than a `draft` state snapshot. Reading state would
  // race when the value arrives all at once and Enter follows immediately —
  // a paste-then-Enter, or a programmatic fill — because React may not have
  // re-rendered the new draft into the commit closure yet.
  const ref = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  const begin = () => { setSaveError(null); setEditing(true); };

  const commit = async () => {
    setEditing(false);
    const raw = (ref.current?.value ?? "").trim();
    if (raw === (value ?? "").trim()) return; // unchanged
    if (field === "title" && raw.length === 0) {
      setSaveError("A title is required. The previous title was kept.");
      return;
    }

    let next: string | number | null;
    if (type === "number") {
      if (raw.length === 0) {
        next = null;
      } else {
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) { setSaveError("Enter a valid number."); return; }
        next = parsed;
      }
    } else {
      next = raw.length > 0 ? raw : null;
    }

    setSaving(true);
    try {
      const res = await patchEntityField(
        edit.type,
        edit.id,
        edit.orgSlug,
        edit.workspaceSlug,
        field,
        next
      );
      setSaveError(null);
      edit.onSaved(res.data);
    } catch {
      // Rejected — the panel data is unchanged, so nothing to revert; say so.
      setSaveError(field === "title" ? "Could not save the title. The previous title was kept." : "Could not save that change. Try again.");
    } finally {
      setSaving(false);
    }
  };

  if (multiline) return <EditableMarkdownText key={`${edit.orgSlug}/${edit.workspaceSlug}/${edit.type}/${edit.id}/${field}`} value={value} field={field} edit={edit} placeholder={placeholder} className={className} />;

  if (editing) {
    const shared = {
      autoFocus: true,
      defaultValue: value ?? "",
      onBlur: commit,
      placeholder,
      "aria-label": `Edit ${field}`,
      className: `w-full rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-ring ${className ?? ""}`,
    };
    return (
      <input
        {...shared}
        type={type === "number" ? "number" : "text"}
        ref={ref as React.RefObject<HTMLInputElement>}
        onKeyDown={(e) => {
          if (e.key === "Enter") void commit();
          if (e.key === "Escape") setEditing(false);
        }}
      />
    );
  }

  const isEmpty = !value || value.trim().length === 0;
  return (
    <>
      <button
        type="button"
        onClick={begin}
        disabled={saving}
        title="Click to edit"
        className={`group/edit text-left rounded-md -mx-1 px-1 hover:bg-muted/60 transition-colors ${saving ? "opacity-60" : ""} ${className ?? ""}`}
      >
        {isEmpty ? (
          <span className="text-sm text-muted-foreground italic">
            {placeholder ?? "Add…"}
          </span>
        ) : (
          <span className="whitespace-pre-wrap">{value}</span>
        )}
      </button>
      {saveError && <p role="alert" className="text-xs font-normal text-destructive">{saveError}</p>}
    </>
  );
}

function EditableMarkdownText({ value, field, edit, placeholder, className }: {
  value: string | null;
  field: string;
  edit: EditContext;
  placeholder?: string;
  className?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function save() {
    const raw = draft.trim();
    if (pending.current || raw === (value ?? "").trim()) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await patchEntityField(edit.type, edit.id, edit.orgSlug, edit.workspaceSlug, field, raw || null);
      if (!mounted.current) return;
      edit.onSaved(result.data);
      setEditing(false);
    } catch {
      if (mounted.current) setError("Could not save the description. Your draft is preserved. Try again.");
    } finally {
      pending.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  if (editing) return <MarkdownDescriptionEditor value={draft} onChange={setDraft} label="Description" actions={{ onSave: () => void save(), onCancel: () => setEditing(false), dirty: draft.trim() !== (value ?? "").trim(), saving, error }} />;

  return (
    <div className={`group/edit relative min-w-0 rounded-md -mx-1 px-1 pr-9 ${className ?? ""}`}>
      {!value?.trim() ? <span className="text-sm text-muted-foreground italic">{placeholder ?? "Add…"}</span> : <MarkdownContent>{value}</MarkdownContent>}
      <button type="button" onClick={() => { setDraft(value ?? ""); setError(null); setEditing(true); }} aria-label={`Edit ${field}`} className="absolute right-1 top-1 rounded px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">Edit</button>
    </div>
  );
}

export type StatusOption = { label: string; className?: string };

/**
 * A status/horizon dropdown that persists on change. `options` are the raw
 * enum values in display order; `map` gives each its label + badge colors
 * (the same per-entity map the panels already keep for read-only rendering).
 */
export function StatusSelect({
  value,
  field,
  options,
  map,
  edit,
  label,
}: {
  value: string;
  field: string;
  options: readonly string[];
  map: Record<string, StatusOption>;
  edit: EditContext;
  label?: string;
}) {
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);

  const onChange = async (next: string | null) => {
    if (!next || next === value || pending.current) return;
    pending.current = true;
    setSaving(true);
    try {
      const res = await patchEntityField(
        edit.type,
        edit.id,
        edit.orgSlug,
        edit.workspaceSlug,
        field,
        next
      );
      edit.onSaved(res.data);
    } catch {
      // leave as-is on failure
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return (
    <Select value={value} onValueChange={onChange} disabled={saving}>
      <SelectTrigger
        aria-label={label}
        size="sm"
        className={`w-fit border-0 ${map[value]?.className ?? "bg-surface-inset text-text-secondary"}`}
      >
        <span className="text-xs font-medium">{map[value]?.label ?? value}</span>
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o} value={o}>
            {map[o]?.label ?? o}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
