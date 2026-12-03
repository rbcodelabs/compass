"use client";

import { useState, useTransition } from "react";
import { LinkIcon, PlusIcon } from "lucide-react";
import { addLinkedTask, linkExistingTask, unlinkTaskFromEntity } from "@/app/[orgSlug]/[workspaceSlug]/tasks/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/patterns/status-badge";
import { LinkExistingDialog } from "@/components/links/link-existing-dialog";
import { usePanelContext, type EntityPanelType } from "@/components/panels/panel-context";
import { RelationList } from "@/components/panels/panel-parts";
import type { MemberData, TaskLinkedType, TaskPriority, TaskStatus } from "@/lib/types";
import { TaskAssigneePicker } from "@/components/tasks/task-assignee-picker";
import type { ResolvedTaskAssignee, TaskAssignee } from "@/lib/task-assignment";
import { announceAgentRun } from "@/lib/ui/agent-run-toast";

export type LinkedTaskData = {
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority | null;
  assigneeUserId: string | null;
  assigneeAgentId?: string | null;
  assignee?: ResolvedTaskAssignee | null;
  ownerName: string | null;
};

const STATUS: Record<TaskStatus, { label: string; variant: "neutral" | "info" | "warning" | "danger" | "success" }> = {
  BLOCKED: { label: "Blocked", variant: "danger" },
  IN_REVIEW: { label: "In Review", variant: "warning" },
  IN_PROGRESS: { label: "In Development", variant: "info" },
  DONE: { label: "Complete", variant: "success" },
  TODO: { label: "Not Started", variant: "neutral" },
  BACKLOG: { label: "Not Started", variant: "neutral" },
  CANCELLED: { label: "Cancelled", variant: "neutral" },
};

// Maps a TaskLink target type to the entity-detail panel type it corresponds
// to, so a change here live-refreshes any other open panel on the same
// entity (see usePanelContext/notifyEntityMutated). DOC is intentionally
// absent — a Doc is a full page, not a side panel, so there's nothing to
// notify; its own page just re-fetches via `onChanged`. DECISION isn't a
// linkable target this section ever renders for.
const NOTIFY_TYPE: Partial<Record<TaskLinkedType, EntityPanelType>> = {
  OPPORTUNITY: "opportunity",
  SOLUTION: "solution",
  ROADMAP_ITEM: "roadmapItem",
  OBJECTIVE: "objective",
  KEY_RESULT: "keyResult",
  EXPERIMENT: "experiment",
  FEEDBACK_ITEM: "feedback",
};

type Props = {
  linkedType: TaskLinkedType;
  linkedId: string;
  orgSlug: string;
  workspaceSlug: string;
  revalidatePathStr: string;
  tasks: LinkedTaskData[];
  linkableTasks: Array<{ id: string; title: string }>;
  members: MemberData[];
  onChanged: () => Promise<void>;
};

/**
 * The "Delivery tasks" section rendered on every TaskLink-eligible detail
 * surface (Opportunity, Solution, Roadmap Item, Objective, Key Result, Doc,
 * Experiment, Feedback Item panels). Originally roadmap-item-only
 * (roadmap-delivery-tasks.tsx); generalized so every linkable object type
 * gets the same inline "add a task" / "link an existing task" affordance
 * without duplicating the form and dialog markup.
 */
export function LinkedTasksSection({ linkedType, linkedId, orgSlug, workspaceSlug, revalidatePathStr, tasks, linkableTasks, members, onChanged }: Props) {
  const { notifyEntityMutated } = usePanelContext();
  const [addOpen, setAddOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkTaskId, setLinkTaskId] = useState<string | null>(null);
  const [linkSearch, setLinkSearch] = useState("");
  const [assignee, setAssignee] = useState<TaskAssignee>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function finishMutation() {
    return onChanged().then(() => {
      const notifyType = NOTIFY_TYPE[linkedType];
      if (notifyType) notifyEntityMutated(notifyType, linkedId);
    });
  }

  function handleAdd(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const title = new FormData(form).get("title")?.toString().trim() ?? "";
    if (!title) return;
    setError(null);
    startTransition(async () => {
      try {
        const added = await addLinkedTask(orgSlug, workspaceSlug, linkedType, linkedId, { title, assignee }, revalidatePathStr);
        announceAgentRun(added.agentRun);
        await finishMutation();
        form.reset();
        setAssignee(null);
        setAddOpen(false);
      } catch {
        setError("Could not add the task. Please try again.");
      }
    });
  }

  function handleLink() {
    if (!linkTaskId) return;
    setError(null);
    startTransition(async () => {
      try {
        await linkExistingTask(orgSlug, workspaceSlug, linkedType, linkedId, linkTaskId, revalidatePathStr);
        await finishMutation();
        setLinkTaskId(null);
        setLinkSearch("");
        setLinkOpen(false);
      } catch {
        setError("Could not link the task. Please try again.");
      }
    });
  }

  function handleUnlink(taskId: string) {
    setError(null);
    startTransition(async () => {
      try {
        await unlinkTaskFromEntity(orgSlug, workspaceSlug, linkedType, linkedId, taskId, revalidatePathStr);
        await finishMutation();
      } catch {
        setError("Could not unlink the task. Please try again.");
      }
    });
  }

  const needle = linkSearch.trim().toLowerCase();
  const linkCandidates = linkableTasks.filter((task) => !needle || task.title.toLowerCase().includes(needle)).slice(0, 50).map((task) => ({ id: task.id, title: task.title }));

  const memberName = (task: LinkedTaskData) => {
    const member = task.assigneeUserId ? members.find((candidate) => candidate.userId === task.assigneeUserId) : null;
    return task.assignee
      ? `${task.assignee.type === "AGENT" ? "Agent: " : ""}${task.assignee.displayName}${task.assignee.available ? "" : " (unavailable)"}`
      : member?.name || member?.email || (task.assigneeUserId || task.assigneeAgentId ? "Unavailable assignee" : task.ownerName);
  };

  return (
    <div className="flex flex-col gap-2">
      <RelationList
        items={tasks.map((task) => {
          const assigneeName = memberName(task);
          return {
            type: "task" as const,
            id: task.id,
            title: task.title,
            badgeNode: <StatusBadge status={STATUS[task.status].variant}>{STATUS[task.status].label}</StatusBadge>,
            meta: (
              <>
                <span className="capitalize">{(task.priority ?? "MEDIUM").toLowerCase()}</span>
                {assigneeName && <span className="max-w-32 truncate">{assigneeName}</span>}
              </>
            ),
          };
        })}
        empty="No active delivery tasks are linked yet."
        listLabel="Delivery tasks"
        removeDisabled={isPending}
        onRemove={(item) => handleUnlink(item.id)}
      />

      {error && !linkOpen && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {addOpen ? (
        <form onSubmit={handleAdd} className="flex flex-col gap-2 rounded-lg border p-2.5">
          <Label htmlFor={`linked-task-title-${linkedId}`}>Task title</Label>
          <Input id={`linked-task-title-${linkedId}`} name="title" placeholder="What needs doing?" autoFocus required disabled={isPending} />
          {members.length > 0 && (
            <TaskAssigneePicker members={members} value={assignee} onChange={setAssignee} disabled={isPending} />
          )}
          <div className="flex gap-2"><Button type="submit" size="sm" disabled={isPending}>{isPending ? "Adding…" : "Add task"}</Button><Button type="button" size="sm" variant="ghost" onClick={() => setAddOpen(false)} disabled={isPending}>Cancel</Button></div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => setAddOpen(true)}><PlusIcon className="size-3.5" />Add task</Button>
          <Button type="button" size="sm" variant="ghost" aria-label="Link existing task" onClick={() => setLinkOpen(true)} disabled={linkableTasks.length === 0}><LinkIcon className="size-3.5" />Link existing</Button>
        </div>
      )}

      <LinkExistingDialog
        open={linkOpen}
        onOpenChange={(next) => { setLinkOpen(next); if (!next) { setLinkSearch(""); setLinkTaskId(null); } }}
        idBase={`linked-task-link-${linkedId}`}
        noun="task"
        plural="tasks"
        candidates={linkCandidates}
        selected={linkTaskId}
        onSelectedChange={setLinkTaskId}
        search={linkSearch}
        onSearchChange={(value) => { setLinkSearch(value); setLinkTaskId(null); }}
        searching={false}
        pending={isPending}
        error={linkOpen ? error : null}
        onSubmit={() => handleLink()}
        help="Search by title. Tasks already linked here, and cancelled tasks, are not listed."
      />
    </div>
  );
}
