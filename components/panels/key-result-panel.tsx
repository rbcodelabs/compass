"use client";
import { useRef, useState, useTransition } from "react";
import { Discussion } from "@/components/comments/discussion";

import {
  useEntityDetail,
  PanelSkeleton,
  PanelError,
  PanelContainer,
  PanelTitle,
  Section,
  RelationList,
  type RelationItem,
  type EditContext,
} from "./panel-parts";
import { LinkedTasksSection, type LinkedTaskData } from "@/components/tasks/linked-tasks-section";
import type { MemberData } from "@/lib/types";
import { useLabels, useThinkingModel } from "@/components/thinking-model/thinking-model-provider";
import { LinkedSolutionsSection } from "./linked-solutions-section";
import { LinkedRelations } from "./linked-relations";
import { listSupportingObjectiveCandidates, setSupportingObjectiveLink } from "@/app/[orgSlug]/[workspaceSlug]/okrs/hierarchy-link-actions";
import { listKeyResultLinkCandidates } from "@/app/[orgSlug]/[workspaceSlug]/discovery/key-result-link-actions";
import { linkOpportunityToKeyResult } from "@/app/[orgSlug]/[workspaceSlug]/discovery/actions";
import { cycleRouteSegment, noCycleLabel } from "@/lib/okr-cycle-scope";
import { MeasurementsPanel } from "@/components/analytics/measurements-panel";
import { CheckInForm } from "@/components/okrs/check-in-form";
import { CheckInHistory, KrHero, KrSparkline } from "@/components/okrs/kr-progress-history";
import { cycleTiming } from "@/lib/okr-cycle-rollup";
import { Combobox, ComboboxContent } from "@/components/ui/combobox";
import { listKeyResultMoveTargets, moveKeyResult } from "@/app/[orgSlug]/[workspaceSlug]/okrs/actions";
import type { KeyResultMoveTarget } from "@/lib/okr-hierarchy";
import "@/components/okrs/okrs-gallery.css";
import { usePanelHeaderActions } from "./panel-header-actions";

type KeyResultData = {
  id: string;
  title: string;
  current: number;
  target: number;
  unit: string | null;
  objective: { id: string; title: string; cycleId: string | null; cycle?: { startDate: string; endDate: string } | null } | null;
  checkIns: Array<{ id: string; value: number; note: string | null; createdAt: string }>;
  roadmapItems: Array<{ id: string; title: string; horizon: string; status: string }>;
  opportunities: Array<{ id: string; title: string; status: string }>;
  supportingObjectives: Array<{
    id: string;
    title: string;
    status: string;
    cycle: { id: string; title: string } | null;
    squad: { id: string; name: string; color: string } | null;
    keyResults: Array<{ current: number; target: number }>;
  }>;
  /** Typed Solution<->Key Result links (Phase 4B). Only sent for presets that offer the link. */
  linkedSolutions?: Array<{ id: string; title: string }>;
  deliveryTasks: LinkedTaskData[];
  linkableTasks: Array<{ id: string; title: string }>;
  members: MemberData[];
};

/**
 * "Move to…" for a Key Result: loads the valid target Objectives when opened (the server filters out closed cycles,
 * the Key Result's own subtree and cycles that no longer fit its supporters) and re-validates on the move itself.
 */
function MoveKeyResultControl({
  keyResultId,
  orgSlug,
  workspaceSlug,
  onMoved,
}: {
  keyResultId: string;
  orgSlug: string;
  workspaceSlug: string;
  onMoved: () => void;
}) {
  const labels = useLabels();
  const anchorRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState<KeyResultMoveTarget[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setError(null);
    setTargets(null);
    listKeyResultMoveTargets(keyResultId)
      .then(setTargets)
      .catch((e) => {
        setTargets([]);
        setError(e instanceof Error ? e.message : `Could not load ${labels.objective.lowerPlural}.`);
      });
  };

  const handleSelect = (objectiveId: string | null) => {
    if (!objectiveId) return;
    setError(null);
    startTransition(async () => {
      try {
        const result = await moveKeyResult(keyResultId, objectiveId, orgSlug, workspaceSlug);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setOpen(false);
        // moveKeyResult revalidates the OKR and discovery layouts, which re-renders the open page.
        onMoved();
      } catch (e) {
        setError(e instanceof Error ? e.message : `Could not move the ${labels.keyResult.lower}.`);
      }
    });
  };

  return (
    <div ref={anchorRef} className="mt-1.5">
      <button
        type="button"
        onClick={() => handleOpenChange(!open)}
        disabled={isPending}
        className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
      >
        {isPending ? "Moving…" : `Move to another ${labels.objective.lower}…`}
      </button>
      <Combobox
        items={(targets ?? []).map((objective) => ({
          value: objective.id,
          label: `${objective.title} ${objective.cycleTitle}`,
          render: (
            <span className="flex min-w-0 flex-col text-left">
              <span className="truncate text-xs font-medium">{objective.title}</span>
              <span className="truncate text-[11px] text-muted-foreground">{objective.cycleTitle}</span>
            </span>
          ),
        }))}
        value={null}
        onValueChange={handleSelect}
        disabled={isPending}
        open={open}
        onOpenChange={handleOpenChange}
      >
        <ComboboxContent
          anchor={anchorRef}
          align="start"
          inputPlaceholder={`Search ${labels.objective.lowerPlural}…`}
          emptyMessage={targets === null ? "Loading…" : `No ${labels.objective.lowerPlural} this ${labels.keyResult.lower} can move to.`}
        />
      </Combobox>
      {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
    </div>
  );
}

export function KeyResultPanel({
  id,
  orgSlug,
  workspaceSlug,
}: {
  id: string;
  orgSlug: string;
  workspaceSlug: string;
}) {
  const { data, error, displayId, mutate, refresh } = useEntityDetail<KeyResultData>(
    "keyResult",
    id,
    orgSlug,
    workspaceSlug
  );
  usePanelHeaderActions(
    data?.objective ? { fullPageHref: `/${orgSlug}/${workspaceSlug}/okrs/${cycleRouteSegment(data.objective.cycleId)}` } : {},
  );

  // Fixed at mount: the panel is client-fetched (never server-rendered), so there is no hydration drift,
  // and the sparkline/pace marker don't jitter between renders.
  const [now] = useState(() => Date.now());
  const labels = useLabels();
  const thinkingModel = useThinkingModel();
  const showLinkedSolutions = thinkingModel.links.solToKr !== "hidden";
  const cyclesSubdued = thinkingModel.cycles === "subdued";

  if (error) return <PanelError label={labels.keyResult.lower} />;
  if (!data) return <PanelSkeleton />;

  const edit: EditContext = {
    type: "keyResult",
    id,
    orgSlug,
    workspaceSlug,
    onSaved: (d) => mutate(d as KeyResultData),
  };

  const cycleDates = data.objective?.cycle ?? null;
  const timing = cycleDates ? cycleTiming(cycleDates.startDate, cycleDates.endDate, new Date(now)) : null;
  const elapsed = timing?.phase === "running" ? timing.percentElapsed : null;

  const objectiveItems: RelationItem[] = data.objective
    ? [{ type: "objective", id: data.objective.id, title: data.objective.title }]
    : [];
  const okrPath = data.objective ? `/${orgSlug}/${workspaceSlug}/okrs/${cycleRouteSegment(data.objective.cycleId)}` : `/${orgSlug}/${workspaceSlug}/okrs`;
  const setOpportunityKr = async (oppId: string, krId: string | null) => {
    try {
      await linkOpportunityToKeyResult(oppId, krId, okrPath);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "Could not update the link." };
    }
  };
  const roadmapItems: RelationItem[] = data.roadmapItems.map((r) => ({
    type: "roadmapItem",
    id: r.id,
    title: r.title,
    badge: { label: r.horizon, className: "bg-surface-inset text-text-secondary" },
  }));
  const supportingItems: RelationItem[] = data.supportingObjectives.map((objective) => {
    // Subdued cycles (Torres): name the cycle where there is one, never a "no cycle" placeholder.
    const cycleTitle = objective.cycle?.title ?? (cyclesSubdued ? null : noCycleLabel(labels.cycle));
    const progress = objective.keyResults.length
      ? Math.round(
          objective.keyResults.reduce(
            (sum, kr) => sum + (kr.target > 0 ? Math.min(100, (kr.current / kr.target) * 100) : 0),
            0
          ) / objective.keyResults.length
        )
      : 0;
    return {
      type: "objective",
      id: objective.id,
      title: objective.title,
      badge: {
        label: cycleTitle ? `${cycleTitle} · ${progress}%` : `${progress}%`,
        className: "bg-accent text-accent-foreground",
      },
    };
  });

  return (
    <PanelContainer entity={{ type: edit.type, id: edit.id, title: data.title }}>
      <PanelTitle displayId={displayId} title={data.title} edit={edit} />
      <MeasurementsPanel orgSlug={orgSlug} workspaceSlug={workspaceSlug} target={{ targetType: "KEY_RESULT", targetId: data.id }} compact />

      <KrHero current={data.current} target={data.target} unit={data.unit} elapsed={elapsed}
            hideProgress={timing?.phase === "upcoming"} />

      <section className="okx-psec" aria-label="Check-ins">
        <h3 className="okx-psec-h">
          Check-ins <span>{data.checkIns.length}</span>
        </h3>
        <KrSparkline points={data.checkIns} target={data.target} cycle={cycleDates} now={now} />
        <CheckInHistory points={data.checkIns} unit={data.unit} />
        <div>
          <CheckInForm
            keyResultId={data.id}
            keyResultTitle={data.title}
            currentValue={data.current}
            orgSlug={orgSlug}
            workspaceSlug={workspaceSlug}
            onSaved={refresh}
          />
        </div>
      </section>

      <Section label={labels.objective.singular}>
        <RelationList items={objectiveItems} empty={`No parent ${labels.objective.lower}.`} />
        <MoveKeyResultControl keyResultId={id} orgSlug={orgSlug} workspaceSlug={workspaceSlug} onMoved={refresh} />
      </Section>

      <Section label={`Supporting ${labels.objective.plural}`} count={data.supportingObjectives.length} testId="kr-supporting-objectives">
        <LinkedRelations
          type="objective"
          linked={supportingItems}
          noun={labels.objective.lower}
          plural={labels.objective.lowerPlural}
          help={`Search by name. Only ${labels.objective.lowerPlural} that fit inside this ${labels.keyResult.lower}'s ${labels.cycle.lower} and don't already support another are listed.`}
          loadCandidates={() => listSupportingObjectiveCandidates(id)}
          onAdd={(objectiveId) => setSupportingObjectiveLink(orgSlug, workspaceSlug, id, objectiveId, true)}
          onRemove={(objectiveId) => setSupportingObjectiveLink(orgSlug, workspaceSlug, id, objectiveId, false)}
          onChanged={refresh}
        />
      </Section>

      <Section label={`Linked ${labels.opportunity.plural}`} count={data.opportunities.length} testId="kr-linked-opportunities">
        <LinkedRelations
          type="opportunity"
          linked={data.opportunities}
          noun={labels.opportunity.lower}
          plural={labels.opportunity.lowerPlural}
          loadCandidates={async () =>
            (await listKeyResultLinkCandidates(id)).opportunities.map((o) => ({
              id: o.id,
              title: o.title,
              hint: o.otherKeyResultTitle ? `Currently under ${o.otherKeyResultTitle}; adding moves it here` : null,
            }))
          }
          onAdd={(oppId) => setOpportunityKr(oppId, id)}
          onRemove={(oppId) => setOpportunityKr(oppId, null)}
          onChanged={refresh}
        />
      </Section>

      {/* Phase 4B: present only for presets that offer the Solution <-> Key Result link (the fetcher omits it for CLASSIC). */}
      {showLinkedSolutions && (
        <LinkedSolutionsSection keyResultId={data.id} solutions={data.linkedSolutions ?? []} onChanged={refresh} />
      )}

      <Section label="Roadmap" count={data.roadmapItems.length}>
        <RelationList items={roadmapItems} empty="Not on the roadmap." />
      </Section>

      <Section label="Delivery tasks" count={data.deliveryTasks.length}>
        <LinkedTasksSection
          linkedType="KEY_RESULT"
          linkedId={data.id}
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          revalidatePathStr={data.objective ? `/${orgSlug}/${workspaceSlug}/okrs/${cycleRouteSegment(data.objective.cycleId)}` : `/${orgSlug}/${workspaceSlug}/okrs`}
          tasks={data.deliveryTasks}
          linkableTasks={data.linkableTasks}
          members={data.members}
          onChanged={refresh}
        />
      </Section>
      <Discussion targetType="KEY_RESULT" targetId={id} />
    </PanelContainer>
  );
}
