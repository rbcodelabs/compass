"use client";
import { useLabels } from "@/components/thinking-model/thinking-model-provider";
import { Discussion } from "@/components/comments/discussion";

import {
  useEntityDetail,
  PanelSkeleton,
  PanelError,
  PanelContainer,
  PanelTitle,
  EditableText,
  StatusSelect,
  Section,
  Field,
  type RelationItem,
  type EditContext,
} from "./panel-parts";
import {
  FEEDBACK_STATUSES,
  FEEDBACK_STATUS_OPTIONS,
  FEEDBACK_TYPE_OPTIONS,
} from "@/lib/feedback-meta";
import { FeedbackAttachments } from "@/components/feedback/feedback-attachments";
import { LinkedRelations } from "./linked-relations";
import { linkFeedbackToOpportunity } from "@/app/[orgSlug]/[workspaceSlug]/feedback/actions";
import { listFeedbackOpportunityCandidates } from "@/app/[orgSlug]/[workspaceSlug]/feedback/link-candidates";

import { LinkedTasksSection, type LinkedTaskData } from "@/components/tasks/linked-tasks-section";
import type { MemberData } from "@/lib/types";
import { usePanelHeaderActions } from "./panel-header-actions";

type FeedbackData = {
  id: string;
  title: string;
  description: string | null;
  type: string;
  status: string;
  voteCount: number;
  submitterName: string | null;
  opportunity: { id: string; title: string } | null;
  attachments: Array<{
    id: string;
    url: string;
    filename: string;
    fileType: string;
    fileSize: number;
  }>;
  _count: { votes: number };
  deliveryTasks: LinkedTaskData[];
  linkableTasks: Array<{ id: string; title: string }>;
  members: MemberData[];
};

// Labels and tones come from lib/feedback-meta, the single source shared with
// the feedback grid. These used to be a local copy of the same maps whose red
// and violet shades had drifted one step darker than the feedback board's.
const TYPE: Record<string, { label: string; className: string }> = FEEDBACK_TYPE_OPTIONS;

const STATUS: Record<string, { label: string; className: string }> = FEEDBACK_STATUS_OPTIONS;

const STATUS_ORDER = FEEDBACK_STATUSES;

export function FeedbackPanel({
  id,
  orgSlug,
  workspaceSlug,
}: {
  id: string;
  orgSlug: string;
  workspaceSlug: string;
}) {
  const labels = useLabels();
  const { data, error, displayId, mutate, refresh } = useEntityDetail<FeedbackData>(
    "feedback",
    id,
    orgSlug,
    workspaceSlug
  );

  usePanelHeaderActions(
    data
      ? {
          fullPageHref: `/${orgSlug}/${workspaceSlug}/feedback`,
          decision: { subjectType: "FEEDBACK", subjectId: data.id, subjectTitle: data.title },
        }
      : {},
  );

  if (error) return <PanelError label="feedback" />;
  if (!data) return <PanelSkeleton />;

  const edit: EditContext = {
    type: "feedback",
    id,
    orgSlug,
    workspaceSlug,
    onSaved: (d) => mutate(d as FeedbackData),
  };

  const oppItems: RelationItem[] = data.opportunity
    ? [{ type: "opportunity", id: data.opportunity.id, title: data.opportunity.title }]
    : [];

  return (
    <PanelContainer entity={{ type: edit.type, id: edit.id, title: data.title }}>
      <PanelTitle displayId={displayId}
        title={data.title}
        status={TYPE[data.type] ?? { label: data.type }}
        edit={edit}
      />

      <EditableText
        value={data.description}
        field="description"
        edit={edit}
        multiline
        placeholder="Add a description…"
        className="text-sm text-foreground/80 leading-relaxed"
      />

      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Status
          </p>
          <StatusSelect
            value={data.status}
            field="status"
            options={STATUS_ORDER}
            map={STATUS}
            edit={edit}
          />
        </div>
        <Field label="Votes">{data.voteCount}</Field>
        {data.submitterName && <Field label="Submitted by">{data.submitterName}</Field>}
      </div>

      <Section label={`Linked ${labels.opportunity.singular}`} testId="feedback-linked-opportunity">
        <LinkedRelations
          type="opportunity"
          linked={oppItems}
          noun={labels.opportunity.lower}
          plural={labels.opportunity.lowerPlural}
          help={`Search by name. Linking replaces the ${labels.opportunity.lower} this feedback is linked to now.`}
          loadCandidates={() => listFeedbackOpportunityCandidates(orgSlug, workspaceSlug)}
          onAdd={async (opportunityId) => linkFeedbackToOpportunity(orgSlug, workspaceSlug, data.id, opportunityId, null)}
          onRemove={async () => linkFeedbackToOpportunity(orgSlug, workspaceSlug, data.id, null, null)}
          onChanged={refresh}
        />
      </Section>

      <Section label="Attachments" count={data.attachments.length}>
        {data.attachments.length === 0 ? (
          <p className="text-sm text-muted-foreground">No attachments.</p>
        ) : (
          <FeedbackAttachments attachments={data.attachments} size="lg" />
        )}
      </Section>

      <Section label="Delivery tasks" count={data.deliveryTasks.length}>
        <LinkedTasksSection
          linkedType="FEEDBACK_ITEM"
          linkedId={data.id}
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          revalidatePathStr={`/${orgSlug}/${workspaceSlug}/feedback`}
          tasks={data.deliveryTasks}
          linkableTasks={data.linkableTasks}
          members={data.members}
          onChanged={refresh}
        />
      </Section>
      <Discussion targetType="FEEDBACK_ITEM" targetId={id} />
    </PanelContainer>
  );
}
