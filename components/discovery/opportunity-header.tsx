"use client";

import { useState, useTransition } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { SquadPicker } from "@/components/squads/squad-picker";
import {
  updateOpportunityStatus,
  linkOpportunityToKeyResult,
} from "@/app/[orgSlug]/[workspaceSlug]/discovery/actions";
import type { OpportunityStatus, SquadData } from "@/lib/types";
import { OPPORTUNITY_STATUSES, OPPORTUNITY_STATUS_DEFINITIONS, opportunityStatusTooltip } from "@/lib/opportunity-status";
import { MarkdownContent } from "@/components/markdown-content";
import { useLabels, useThinkingModel } from "@/components/thinking-model/thinking-model-provider";
import { OpportunityDrivingKeyResult, OpportunityObjectives, type AvailableObjective } from "@/components/discovery/opportunity-links";
import { EditableText, patchEntityField, type EditContext } from "@/components/panels/panel-parts";

const STATUS_LABELS: Record<OpportunityStatus, string> = Object.fromEntries(
  OPPORTUNITY_STATUSES.map((s) => [s, OPPORTUNITY_STATUS_DEFINITIONS[s].label]),
) as Record<OpportunityStatus, string>;

const STATUS_BADGE_CLASSES: Record<OpportunityStatus, string> = Object.fromEntries(
  OPPORTUNITY_STATUSES.map((s) => [s, OPPORTUNITY_STATUS_DEFINITIONS[s].triggerClassName]),
) as Record<OpportunityStatus, string>;

type KR = {
  id: string;
  title: string;
  objective: { title: string };
  current?: number;
  target?: number;
  unit?: string | null;
};

type AvailableKR = {
  id: string;
  title: string;
  objectiveTitle: string;
};

type Props = {
  opportunity: {
    id: string;
    title: string;
    description: string | null;
    customerSegment: string | null;
    status: OpportunityStatus;
    squadId: string | null;
    linkedKeyResult: KR | null;
  };
  availableKeyResults: AvailableKR[];
  /**
   * Typed Opportunity<->Objective links and the Objectives that can be linked. Used only by presets that make
   * this link primary (the picker); CLASSIC renders nothing extra whatever is passed.
   */
  linkedObjectives?: Array<{ id: string; title: string }>;
  availableObjectives?: AvailableObjective[];
  squads: SquadData[];
  revalidatePathStr: string;
  edit?: EditContext;
  onChanged?: () => void;
};

export function OpportunityHeader({
  opportunity,
  availableKeyResults,
  linkedObjectives = [],
  availableObjectives,
  squads,
  revalidatePathStr,
  edit,
  onChanged,
}: Props) {
  const labels = useLabels();
  const showObjectivePicker = useThinkingModel().links.oppToObjective === "primary" && availableObjectives !== undefined;
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  async function saveField(field: string, value: string | null) {
    if (!edit) return;
    const result = await patchEntityField(edit.type, edit.id, edit.orgSlug, edit.workspaceSlug, field, value);
    edit.onSaved(result.data);
  }

  function handleStatusChange(value: string | null) {
    if (!value) return;
    startTransition(async () => {
      setError(null);
      try {
        if (edit) { await saveField("status", value); return; }
        await updateOpportunityStatus(opportunity.id, value as OpportunityStatus, revalidatePathStr);
        onChanged?.();
      } catch (err) { setError(err instanceof Error ? err.message : "Could not update status."); }
    });
  }

  /** Set or clear the driving Key Result. Patches in place inside the panel, posts the action elsewhere. */
  async function setKeyResult(keyResultId: string | null): Promise<{ ok: boolean; error?: string }> {
    try {
      if (edit) await saveField("linkedKeyResultId", keyResultId);
      else await linkOpportunityToKeyResult(opportunity.id, keyResultId, revalidatePathStr);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : `Could not link ${labels.keyResult.lower}.` };
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Status + meta row */}
      <div className="flex items-center gap-2 flex-wrap">
        {/* Status badge-select */}
        <Select
          value={opportunity.status}
          onValueChange={handleStatusChange}
          disabled={isPending}
        >
          <SelectTrigger
            size="sm"
            className={`w-auto h-6 rounded-full border px-2.5 py-0 text-xs font-medium shadow-none focus-visible:ring-0 [&_svg]:size-3 [&_svg]:opacity-60 ${STATUS_BADGE_CLASSES[opportunity.status]}`}
          >
            {STATUS_LABELS[opportunity.status]}
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(STATUS_LABELS) as OpportunityStatus[]).map((s) => (
              <SelectItem key={s} value={s} title={opportunityStatusTooltip(s)}>
                {STATUS_LABELS[s]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* Customer segment pill */}
        {opportunity.customerSegment && (
          <span className="inline-flex items-center rounded-full bg-surface-inset text-text-secondary px-2.5 py-0.5 text-xs font-medium border border-border-default">
            {opportunity.customerSegment}
          </span>
        )}

        {/* Squad picker */}
        {squads.length > 0 && (
          <SquadPicker
            objectType="opportunity"
            objectId={opportunity.id}
            currentSquadId={opportunity.squadId}
            squads={squads}
            revalidatePathStr={revalidatePathStr}
            onChanged={onChanged}
            onAssign={edit ? (value) => saveField("squadId", value) : undefined}
          />
        )}
      </div>

      {/* Title */}
      <h1 className="text-2xl font-bold tracking-tight text-text-primary leading-tight">
        {edit ? <EditableText value={opportunity.title} field="title" edit={edit} className="w-full" /> : opportunity.title}
      </h1>

      {/* Description */}
      {edit ? (
        <EditableText value={opportunity.description} field="description" edit={edit} multiline placeholder="Add a description…" className="text-muted-foreground max-w-3xl" />
      ) : opportunity.description ? (
        <MarkdownContent className="text-muted-foreground max-w-2xl">{opportunity.description}</MarkdownContent>
      ) : (
        <p className="text-sm text-muted-foreground/50 italic">
          No description yet.
        </p>
      )}

      {showObjectivePicker && (
        <OpportunityObjectives
          opportunityId={opportunity.id}
          linked={linkedObjectives}
          available={availableObjectives ?? []}
          onChanged={() => onChanged?.()}
        />
      )}

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <OpportunityDrivingKeyResult
        linkedKeyResult={opportunity.linkedKeyResult}
        availableKeyResults={availableKeyResults}
        setKeyResult={setKeyResult}
        onChanged={() => onChanged?.()}
      />
    </div>
  );
}
