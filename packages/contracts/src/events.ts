import * as Schema from "effect/Schema";

import {
  EpochMillis,
  EventSequence,
  JobId,
  TrimmedNonEmptyString,
  WorkspaceId,
} from "./baseSchemas.ts";

// Events are stored and replayed, so a change here must still decode old rows.
// Add optional fields or new event types; never repurpose an existing one.
// Events record state changes. Job progress is not one: it streams through `jobs.subscribeProgress`.

const WorkspaceCreatedEvent = Schema.Struct({
  type: Schema.tag("workspace.created"),
  workspaceId: WorkspaceId,
  name: TrimmedNonEmptyString,
});

const WorkspaceRenamedEvent = Schema.Struct({
  type: Schema.tag("workspace.renamed"),
  workspaceId: WorkspaceId,
  name: TrimmedNonEmptyString,
});

const JobQueuedEvent = Schema.Struct({
  type: Schema.tag("job.queued"),
  jobId: JobId,
  workspaceId: WorkspaceId,
  input: TrimmedNonEmptyString,
});

const JobStartedEvent = Schema.Struct({
  type: Schema.tag("job.started"),
  jobId: JobId,
  workspaceId: WorkspaceId,
});

const JobSucceededEvent = Schema.Struct({
  type: Schema.tag("job.succeeded"),
  jobId: JobId,
  workspaceId: WorkspaceId,
  output: Schema.String,
});

const JobFailedEvent = Schema.Struct({
  type: Schema.tag("job.failed"),
  jobId: JobId,
  workspaceId: WorkspaceId,
  error: Schema.String,
});

const JobCancelledEvent = Schema.Struct({
  type: Schema.tag("job.cancelled"),
  jobId: JobId,
  workspaceId: WorkspaceId,
});

export const DomainEvent = Schema.Union([
  WorkspaceCreatedEvent,
  WorkspaceRenamedEvent,
  JobQueuedEvent,
  JobStartedEvent,
  JobSucceededEvent,
  JobFailedEvent,
  JobCancelledEvent,
]);
export type DomainEvent = typeof DomainEvent.Type;

export const EventEnvelope = Schema.Struct({
  sequence: EventSequence,
  occurredAt: EpochMillis,
  event: DomainEvent,
});
export type EventEnvelope = typeof EventEnvelope.Type;
