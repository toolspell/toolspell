import {
  applyJobEvent,
  applyWorkspaceEvent,
  isJobSettled,
  type EventEnvelope,
  type EventSequence,
  type Job,
  type JobId,
  type JobProgressFrame,
  type JobProgressUpdate,
  type JobsStreamItem,
  type Workspace,
  type WorkspaceId,
  type WorkspacesStreamItem,
} from "@toolspell/contracts";

// Client-side state for one subscription. `sequence` is the resume cursor: after a
// reconnect the stream continues from it instead of reloading everything.

export interface WorkspacesView {
  readonly sequence: EventSequence | undefined;
  readonly workspaces: ReadonlyArray<Workspace>;
}

export interface JobsView {
  readonly sequence: EventSequence | undefined;
  readonly workspaceId: WorkspaceId;
  readonly jobs: ReadonlyArray<Job>;
  /** Progress for jobs whose events have not arrived yet, held until they do. */
  readonly earlyProgress: ReadonlyMap<JobId, JobProgressUpdate>;
}

export const emptyWorkspacesView: WorkspacesView = {
  sequence: undefined,
  workspaces: [],
};

export const emptyJobsView = (workspaceId: WorkspaceId): JobsView => ({
  sequence: undefined,
  workspaceId,
  jobs: [],
  earlyProgress: new Map(),
});

/**
 * Applies events newer than the cursor; replayed duplicates after a reconnect are skipped.
 * Returns undefined when no item changed, so the caller keeps its view (and its cursor:
 * replaying a no-op is a no-op). Untouched items keep their identity.
 */
const applyEvents = <Item extends { readonly id: string }>(
  items: ReadonlyArray<Item>,
  sequence: EventSequence | undefined,
  events: ReadonlyArray<EventEnvelope>,
  apply: (current: Item | undefined, envelope: EventEnvelope) => Item | undefined,
  idOf: (envelope: EventEnvelope) => string | undefined,
) => {
  let byId: Map<string, Item> | undefined;
  let changed = false;
  let cursor = sequence;
  for (const envelope of events) {
    if (cursor !== undefined && envelope.sequence <= cursor) continue;
    cursor = envelope.sequence;
    const id = idOf(envelope);
    if (id === undefined) continue;
    byId ??= new Map(items.map((item) => [item.id, item]));
    const current = byId.get(id);
    const next = apply(current, envelope);
    if (next === current) continue;
    changed = true;
    if (next === undefined) byId.delete(id);
    else byId.set(id, next);
  }
  return byId && changed ? { items: [...byId.values()], sequence: cursor } : undefined;
};

export const applyWorkspacesItem = (
  view: WorkspacesView,
  item: WorkspacesStreamItem,
): WorkspacesView => {
  if (item.type === "snapshot") {
    return { sequence: item.sequence, workspaces: item.workspaces };
  }
  const next = applyEvents(
    view.workspaces,
    view.sequence,
    item.events,
    applyWorkspaceEvent,
    ({ event }) => event.workspaceId,
  );
  return next ? { ...view, workspaces: next.items, sequence: next.sequence } : view;
};

const withProgress = (job: Job, update: Pick<Job, "progress" | "message"> | undefined) =>
  update === undefined ||
  isJobSettled(job.status) ||
  (job.progress === update.progress && job.message === update.message)
    ? job
    : { ...job, progress: update.progress, message: update.message };

/**
 * Live progress of unsettled jobs. Progress is not an event, so the cursor stays. A frame can
 * reach a job before its events do (a resume streams them in pages), so it is held until then.
 */
const applyProgress = (view: JobsView, frame: JobProgressFrame): JobsView => {
  const updates = new Map(frame.updates.map((update) => [update.jobId, update]));
  let changed = false;
  const jobs = view.jobs.map((job) => {
    const update = updates.get(job.id);
    updates.delete(job.id);
    const next = withProgress(job, update);
    if (next !== job) changed = true;
    return next;
  });
  if (updates.size > 0) {
    return {
      ...view,
      jobs: changed ? jobs : view.jobs,
      earlyProgress: holdProgress(view.earlyProgress, updates.values()),
    };
  }
  return changed ? { ...view, jobs } : view;
};

// Progress for a job that never shows up would otherwise pile up for the life of the view.
const MAX_EARLY_PROGRESS = 256;

const holdProgress = (
  held: ReadonlyMap<JobId, JobProgressUpdate>,
  updates: Iterable<JobProgressUpdate>,
) => {
  const next = new Map(held);
  for (const update of updates) {
    next.delete(update.jobId);
    next.set(update.jobId, update);
  }
  for (const id of next.keys()) {
    if (next.size <= MAX_EARLY_PROGRESS) break;
    next.delete(id);
  }
  return next;
};

/** Applies held progress to the jobs that arrived; a settled job's progress is final already. */
const takeEarlyProgress = (view: JobsView): JobsView => {
  if (view.earlyProgress.size === 0) return view;
  const earlyProgress = new Map(view.earlyProgress);
  const jobs = view.jobs.map((job) => {
    const update = earlyProgress.get(job.id);
    earlyProgress.delete(job.id);
    return withProgress(job, update);
  });
  return earlyProgress.size === view.earlyProgress.size ? view : { ...view, jobs, earlyProgress };
};

export const applyJobsItem = (
  view: JobsView,
  item: JobsStreamItem | JobProgressFrame,
): JobsView => {
  if (item.type === "progress") return applyProgress(view, item);
  if (item.type === "snapshot") {
    // A snapshot behind the cursor is another history, so nothing carries over. Otherwise it holds
    // the projection's progress, which frames never update.
    if (view.sequence !== undefined && item.sequence < view.sequence) {
      return { ...view, sequence: item.sequence, jobs: item.jobs, earlyProgress: new Map() };
    }
    const known = new Map(view.jobs.map((job) => [job.id, job]));
    const jobs = item.jobs.map((job) => {
      const before = known.get(job.id);
      return withProgress(job, before && !isJobSettled(before.status) ? before : undefined);
    });
    return takeEarlyProgress({ ...view, sequence: item.sequence, jobs });
  }
  const next = applyEvents(view.jobs, view.sequence, item.events, applyJobEvent, ({ event }) =>
    "jobId" in event ? event.jobId : undefined,
  );
  return next ? takeEarlyProgress({ ...view, jobs: next.items, sequence: next.sequence }) : view;
};
