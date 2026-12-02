// Adapted from T3 Code (MIT): apps/server/src/orchestration-v2/EventSink.ts (catchUp),
// apps/server/src/persistence/OrchestrationEventStore.ts (paged reads),
// apps/server/src/orchestration-v2/ThreadStream.ts (resume byte budget) and
// apps/server/src/orchestration-v2/LiveStreamBudget.ts (replayAndBufferProjectedLiveEvents).
import {
  isWorkspaceEvent,
  WORKSPACE_EVENT_TYPES,
  type EventEnvelope,
  EventSequence,
  type EventsBatch,
  type JobsStreamItem,
  type LiveStreamBufferError,
  type WorkspaceId,
  type WorkspacesStreamItem,
} from "@toolspell/contracts";
import * as NodeSqliteClient from "@toolspell/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import { EventSink, type EventFilter } from "./EventSink.ts";
import { ProjectionStore } from "./ProjectionStore.ts";

export interface SubscriptionsShape {
  readonly workspaces: (
    afterSequence: EventSequence | undefined,
  ) => Stream.Stream<WorkspacesStreamItem, SqlError.SqlError | LiveStreamBufferError>;
  readonly jobs: (
    workspaceId: WorkspaceId,
    afterSequence: EventSequence | undefined,
  ) => Stream.Stream<JobsStreamItem, SqlError.SqlError | LiveStreamBufferError>;
}

export class Subscriptions extends Context.Service<Subscriptions, SubscriptionsShape>()(
  "toolspell/core/Subscriptions",
) {}

/** Rows per resume page, counting rows this build cannot decode. */
const RESUME_PAGE_SIZE = 256;
/**
 * Stored payload bytes per resume page, T3 Code's `THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES`: decoded
 * events take more memory than their JSON, and a client applies a page only once all of it
 * arrived. A larger event goes out alone.
 */
const RESUME_PAGE_MAX_BYTES = 1_048_576;

interface Page {
  readonly after: EventSequence | undefined;
  /** The head the first page read; undefined until then. */
  readonly through: EventSequence | undefined;
  /** Whether an earlier page sent events. */
  readonly sent: boolean;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink;
  const projections = yield* ProjectionStore;

  /**
   * A snapshot (or the events after the client's cursor, in pages), then matching live events. It
   * subscribes before reading, so no commit falls in between, and drops live events the catch-up
   * covers. The resume page the client holds counts against the live buffer, a snapshot does not,
   * so a large snapshot still goes out. An overflow ends the catch-up at once.
   */
  const scoped = <Snapshot extends { readonly type: "snapshot" }>(options: {
    readonly afterSequence: EventSequence | undefined;
    readonly snapshot: (head: EventSequence) => Effect.Effect<Snapshot, SqlError.SqlError>;
    /** Narrows the resume read in SQL; it must keep every event `matches` accepts. */
    readonly filter: EventFilter;
    readonly matches: (envelope: EventEnvelope) => boolean;
  }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // The catch-up sends every matching event at or below it, so live events up to it are
        // duplicates. Known once the first page or the snapshot reads the head.
        let covered = EventSequence.make(0);
        const live = yield* sink.live(
          (envelope) => envelope.sequence > covered && options.matches(envelope),
        );
        const readPage = (page: Page) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                // Read with each page: pruning may pass the page cursor while a slow client reads.
                const { head, prunedThrough } = yield* sink.replayBounds;
                const after = page.after;
                // A cursor past the head means the server's database was replaced, and one below
                // the pruned boundary may have missed deleted events; both start over. A cursor at
                // the head missed nothing.
                if (
                  after === undefined ||
                  after > head ||
                  (after < head && after < prunedThrough)
                ) {
                  covered = head;
                  return [[yield* options.snapshot(head)], Option.none<Page>()] as const;
                }
                // The first page fixes the head: later commits arrive live.
                const through = page.through ?? head;
                covered = through;
                const read = yield* sink.readAfter(after, {
                  ...options.filter,
                  through,
                  limit: RESUME_PAGE_SIZE,
                  maxBytes: RESUME_PAGE_MAX_BYTES,
                });
                const last = read.lastSequence;
                const done =
                  last === undefined ||
                  last >= through ||
                  (read.rows < RESUME_PAGE_SIZE && !read.cutByBytes);
                const events = read.events.filter(options.matches);
                // A client waits for the first item, so a resume that missed nothing gets one empty
                // batch; any other page without events sends nothing.
                const batch: EventsBatch = { type: "events", events };
                return [
                  events.length > 0 || (done && !page.sent) ? [batch] : [],
                  done
                    ? Option.none<Page>()
                    : Option.some({ after: last, through, sent: page.sent || events.length > 0 }),
                ] as const;
              }),
            )
            // A reader worker serves each page in a short transaction of its own, so neither a
            // large snapshot nor a slow client holds up commits or pins old database pages.
            .pipe(NodeSqliteClient.readOnly);
        const catchUp = Stream.paginate<Page, Snapshot | EventsBatch, SqlError.SqlError>(
          { after: options.afterSequence, through: undefined, sent: false },
          readPage,
        ).pipe(
          // Reads the next page while this one goes out.
          Stream.bufferArray({ capacity: 1 }),
        );
        return live.deliver(catchUp, { charged: (item) => item.type === "events" }).pipe(
          Stream.concat(
            live.stream.pipe(
              // Buffered before the catch-up read the head.
              Stream.filter((envelope) => envelope.sequence > covered),
              Stream.map((envelope): EventsBatch => ({ type: "events", events: [envelope] })),
            ),
          ),
        );
      }),
    );

  return Subscriptions.of({
    workspaces: (afterSequence) =>
      scoped({
        afterSequence,
        snapshot: (head) =>
          Effect.map(projections.listWorkspaces, (workspaces) => ({
            type: "snapshot" as const,
            sequence: head,
            workspaces,
          })),
        filter: { types: WORKSPACE_EVENT_TYPES },
        matches: ({ event }) => isWorkspaceEvent(event),
      }),
    jobs: (workspaceId, afterSequence) =>
      scoped({
        afterSequence,
        snapshot: (head) =>
          Effect.map(projections.listJobs(workspaceId), (jobs) => ({
            type: "snapshot" as const,
            sequence: head,
            workspaceId,
            jobs,
          })),
        filter: { workspaceId },
        matches: ({ event }) => !isWorkspaceEvent(event) && event.workspaceId === workspaceId,
      }),
  });
});

export const layer = Layer.effect(Subscriptions, make);
