// Adapted from T3 Code (MIT): apps/server/src/persistence/OrchestrationEventStore.ts (paged reads,
// and payload bytes summed in SQL as in getReplayStats).
import {
  CommandId,
  DomainEvent,
  EventSequence,
  type EventEnvelope,
  type WorkspaceId,
} from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { deleteInBatches, PRUNE_BATCH_SIZE, settledCutoff } from "../persistence/retention.ts";
import type { OutboxEffect } from "./Decider.ts";
import { EffectOutbox } from "./EffectOutbox.ts";
import { makeLiveBuffer, type LiveFeed, type LiveStreamLimits } from "./LiveStreamBudget.ts";
import { ProjectionStore } from "./ProjectionStore.ts";

const DomainEventJson = Schema.fromJsonString(DomainEvent);

/** The least history a client can resume through; one away longer starts from a snapshot. */
export const REPLAY_WINDOW = Duration.days(1);
/** `event_log_marks`: events at or below the pruned-through sequence may be gone. */
const PRUNED_THROUGH = "pruned-through";
/** The head the previous prune pass saw; the next pass prunes through it once it is due. */
const PRUNE_MARK = "prune-mark";
const encodeEvent = Schema.encodeEffect(DomainEventJson);
const decodeEvent = Schema.decodeUnknownOption(DomainEventJson);

/** What a command's id stands for once it was decided, so a retry gets the same answer. */
export interface ReceiptInput {
  readonly commandId: CommandId;
  /** The record the command targets; a receipt answers only commands on the same one. */
  readonly entity: string;
  readonly commandType: string;
}

export type CommandReceipt =
  | { readonly status: "accepted"; readonly entity: string; readonly sequence: EventSequence }
  | { readonly status: "rejected"; readonly entity: string; readonly error: string };

export interface CommitInput {
  readonly receipt: Option.Option<ReceiptInput>;
  readonly events: ReadonlyArray<DomainEvent>;
  readonly effects: ReadonlyArray<OutboxEffect>;
}

/** Another command recorded this id first, on another entity; the commit rolled back. */
export class ReceiptTakenError extends Schema.TaggedError<ReceiptTakenError>()(
  "ReceiptTakenError",
  { commandId: CommandId },
) {}

/** Narrows a read in SQL, so a stream does not load and decode rows it would drop. */
export interface EventFilter {
  readonly workspaceId?: WorkspaceId;
  readonly types?: ReadonlyArray<DomainEvent["type"]>;
}

export interface ReadOptions extends EventFilter {
  /** Reads no event above this sequence. */
  readonly through?: EventSequence;
  /** Reads at most this many rows, counting rows that no longer decode. */
  readonly limit?: number;
  /**
   * Stops before the row whose stored payload would take the read past this many bytes, counting
   * rows that no longer decode too. The first row is always read, however large.
   */
  readonly maxBytes?: number;
}

/**
 * The decoded events of a read. A page cursor follows `rows` and `lastSequence`, which count
 * the rows this build skips as undecodable too, so skipped rows never end paging early.
 */
export interface EventsRead {
  readonly events: ReadonlyArray<EventEnvelope>;
  readonly rows: number;
  readonly lastSequence: EventSequence | undefined;
  /** Whether `maxBytes` left out rows `limit` allowed, so fewer rows do not mean the end. */
  readonly cutByBytes: boolean;
}

export interface EventSinkShape {
  /**
   * Appends events, applies projections, records the command receipt and queues outbox effects
   * in one transaction, then publishes the events. Returns the sequence of the last event, or the
   * current head when there were none. Commits run one at a time, so events publish in sequence
   * order.
   */
  readonly commit: (
    input: CommitInput,
  ) => Effect.Effect<EventSequence, SqlError.SqlError | ReceiptTakenError>;
  /** Records a rejected command. False when its id already has a receipt. */
  readonly recordRejection: (
    input: ReceiptInput & { readonly error: string },
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  readonly receipt: (
    commandId: CommandId,
  ) => Effect.Effect<Option.Option<CommandReceipt>, SqlError.SqlError>;
  readonly headSequence: Effect.Effect<EventSequence, SqlError.SqlError>;
  /**
   * The head, and the sequence events may be pruned through: a resume from a cursor below both
   * may miss deleted events, so it gets a snapshot instead.
   */
  readonly replayBounds: Effect.Effect<
    { readonly head: EventSequence; readonly prunedThrough: EventSequence },
    SqlError.SqlError
  >;
  readonly readAfter: (
    sequence: EventSequence,
    options?: ReadOptions,
  ) => Effect.Effect<EventsRead, SqlError.SqlError>;
  /**
   * Deletes events that left the replay window, and receipts older than the retention. A pass
   * prunes through the head the previous pass marked, once that mark is a replay window old, so
   * at least a window of history always stays.
   */
  readonly pruneHistory: Effect.Effect<
    { readonly deletedEvents: number; readonly deletedReceipts: number },
    SqlError.SqlError
  >;
  /**
   * Committed events that `matches` accepts, from now on, buffered for a reader that may stall.
   * Subscribe before reading a snapshot so nothing falls in between. `failed` fires on overflow,
   * so a reader can end other work, such as a replay, before it reaches the stream's error.
   */
  readonly live: (
    matches: (envelope: EventEnvelope) => boolean,
    limits?: LiveStreamLimits,
  ) => Effect.Effect<LiveFeed<EventEnvelope>, never, Scope.Scope>;
}

export class EventSink extends Context.Service<EventSink, EventSinkShape>()(
  "toolspell/core/EventSink",
) {}

interface EventRow {
  readonly sequence: number;
  readonly occurred_at: number;
  readonly payload: string;
}

interface ReceiptRow {
  readonly entity: string;
  readonly status: string;
  readonly sequence: number;
  readonly error: string | null;
}

const toSequence = (value: number) => EventSequence.make(value);

// Rows from a newer build that this one cannot decode are skipped, like unknown values on the wire.
const toEnvelopes = (rows: ReadonlyArray<EventRow>): ReadonlyArray<EventEnvelope> =>
  rows.flatMap((row) =>
    Option.match(decodeEvent(row.payload), {
      onNone: () => [],
      onSome: (event) => [
        { sequence: toSequence(row.sequence), occurredAt: row.occurred_at, event },
      ],
    }),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore;
  const outbox = yield* EffectOutbox;
  const listeners = new Set<(envelopes: ReadonlyArray<EventEnvelope>) => Effect.Effect<void>>();
  const commits = yield* Semaphore.make(1);

  const headSequence = sql<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence FROM events
  `.pipe(Effect.map((rows) => toSequence(rows[0]?.sequence ?? 0)));

  const readMark = (name: string) =>
    sql<{ readonly sequence: number; readonly updated_at: number }>`
      SELECT sequence, updated_at FROM event_log_marks WHERE name = ${name}
    `.pipe(Effect.map((rows) => rows[0]));

  const writeMark = (name: string, sequence: number, now: number) => sql`
    INSERT INTO event_log_marks (name, sequence, updated_at) VALUES (${name}, ${sequence}, ${now})
    ON CONFLICT (name) DO UPDATE SET sequence = excluded.sequence, updated_at = excluded.updated_at
  `;

  const replayBounds = sql<{ readonly head: number | null; readonly pruned: number | null }>`
    SELECT
      (SELECT MAX(sequence) FROM events) AS head,
      (SELECT sequence FROM event_log_marks WHERE name = ${PRUNED_THROUGH}) AS pruned
  `.pipe(
    Effect.map(([row]) => ({
      head: toSequence(row?.head ?? 0),
      prunedThrough: toSequence(row?.pruned ?? 0),
    })),
  );

  const pruneHistory = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const mark = yield* readMark(PRUNE_MARK);
    const { head, prunedThrough: through } = yield* replayBounds;
    const due = mark !== undefined && now - mark.updated_at >= Duration.toMillis(REPLAY_WINDOW);
    let deletedEvents = 0;
    if (mark !== undefined && due) {
      const next = Math.max(mark.sequence, through);
      // The boundary goes first, so a resume that reads it takes a snapshot, never a partial replay.
      if (next > through) yield* writeMark(PRUNED_THROUGH, next, now);
      // The newest event stays: the head is the highest sequence, and cursors compare with it.
      deletedEvents = yield* deleteInBatches(sql`
        DELETE FROM events
        WHERE sequence IN (
          SELECT sequence FROM events WHERE sequence <= ${next} AND sequence < ${head}
          ORDER BY sequence LIMIT ${PRUNE_BATCH_SIZE}
        )
        RETURNING sequence
      `);
    }
    if (mark === undefined || due) yield* writeMark(PRUNE_MARK, head, now);
    const cutoff = yield* settledCutoff;
    const deletedReceipts = yield* deleteInBatches(sql`
      DELETE FROM command_receipts
      WHERE command_id IN (
        SELECT command_id FROM command_receipts WHERE recorded_at < ${cutoff}
        LIMIT ${PRUNE_BATCH_SIZE}
      )
      RETURNING command_id
    `);
    return { deletedEvents, deletedReceipts };
  }).pipe(Effect.withSpan("EventSink.pruneHistory"));

  const insertReceipt = (
    input: ReceiptInput,
    receipt: { readonly status: "accepted" | "rejected"; readonly error: string | null },
    sequence: EventSequence,
    now: number,
  ) =>
    sql<{ readonly command_id: string }>`
      INSERT INTO command_receipts (
        command_id, entity, command_type, status, sequence, error, recorded_at
      )
      VALUES (
        ${input.commandId}, ${input.entity}, ${input.commandType}, ${receipt.status}, ${sequence},
        ${receipt.error}, ${now}
      )
      ON CONFLICT (command_id) DO NOTHING
      RETURNING command_id
    `.pipe(Effect.map((rows) => rows.length > 0));

  const commit = Effect.fn("EventSink.commit")(
    function* (input: CommitInput) {
      const now = yield* Clock.currentTimeMillis;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const appended: Array<EventEnvelope> = [];
          for (const event of input.events) {
            const payload = yield* encodeEvent(event).pipe(Effect.orDie);
            const rows = yield* sql<{ readonly sequence: number }>`
              INSERT INTO events (occurred_at, type, workspace_id, payload)
              VALUES (${now}, ${event.type}, ${event.workspaceId}, ${payload})
              RETURNING sequence
            `;
            const envelope = { sequence: toSequence(rows[0]!.sequence), occurredAt: now, event };
            yield* projections.project(envelope);
            appended.push(envelope);
          }
          const sequence = appended.at(-1)?.sequence ?? (yield* headSequence);
          if (Option.isSome(input.receipt)) {
            const inserted = yield* insertReceipt(
              input.receipt.value,
              { status: "accepted", error: null },
              sequence,
              now,
            );
            if (!inserted) {
              return yield* new ReceiptTakenError({ commandId: input.receipt.value.commandId });
            }
          }
          yield* outbox.enqueue(input.effects);
          // Runs uninterruptibly once COMMIT succeeds, so an interrupt right after the commit
          // cannot drop the publish: a subscriber whose cursor moved past it would never recover.
          yield* sql.afterCommit(
            Effect.gen(function* () {
              for (const listener of listeners) yield* listener(appended);
              if (input.effects.length > 0) yield* outbox.notify;
            }),
          );
          return sequence;
        }),
      );
    },
    // Unordered commits could publish a later sequence first, and a reader skips anything at or
    // below its cursor.
    (effect) => commits.withPermits(1)(effect),
  );

  const recordRejection = Effect.fn("EventSink.recordRejection")(function* (
    input: ReceiptInput & { readonly error: string },
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* insertReceipt(
      input,
      { status: "rejected", error: input.error },
      yield* headSequence,
      now,
    );
  });

  const receipt = Effect.fn("EventSink.receipt")(function* (commandId: CommandId) {
    const rows = yield* sql<ReceiptRow>`
      SELECT entity, status, sequence, error FROM command_receipts WHERE command_id = ${commandId}
    `;
    return Option.map(Option.fromNullishOr(rows[0]), (row): CommandReceipt =>
      row.status === "rejected"
        ? { status: "rejected", entity: row.entity, error: row.error ?? "" }
        : { status: "accepted", entity: row.entity, sequence: toSequence(row.sequence) },
    );
  });

  const readAfter = Effect.fn("EventSink.readAfter")(function* (
    sequence: EventSequence,
    options: ReadOptions = {},
  ) {
    const conditions = [sql`sequence > ${sequence}`];
    if (options.through !== undefined) conditions.push(sql`sequence <= ${options.through}`);
    if (options.workspaceId !== undefined) {
      conditions.push(sql`workspace_id = ${options.workspaceId}`);
    }
    if (options.types !== undefined) conditions.push(sql`type IN ${sql.in(options.types)}`);
    const limit = options.limit === undefined ? sql`` : sql`LIMIT ${options.limit}`;
    const budget =
      options.maxBytes === undefined
        ? sql``
        : sql`WHERE page.position = 1 OR page.running <= ${options.maxBytes}`;
    // Sizes come from the row headers; only the rows within the budget load their payloads.
    const rows = yield* sql<EventRow & { readonly available: number }>`
      WITH sized AS (
        SELECT sequence, octet_length(payload) AS size FROM events
        WHERE ${sql.and(conditions)} ORDER BY sequence ${limit}
      ),
      page AS (
        SELECT
          sequence,
          ROW_NUMBER() OVER (ORDER BY sequence) AS position,
          SUM(size) OVER (ORDER BY sequence) AS running,
          COUNT(*) OVER () AS available
        FROM sized
      )
      SELECT events.sequence, events.occurred_at, events.payload, page.available
      FROM page JOIN events ON events.sequence = page.sequence
      ${budget}
      ORDER BY page.sequence
    `;
    const last = rows.at(-1);
    return {
      events: toEnvelopes(rows),
      rows: rows.length,
      lastSequence: last === undefined ? undefined : toSequence(last.sequence),
      cutByBytes: rows.length < (rows[0]?.available ?? 0),
    };
  });

  const live = Effect.fn("EventSink.live")(function* (
    matches: (envelope: EventEnvelope) => boolean,
    limits?: LiveStreamLimits,
  ) {
    const buffer = yield* makeLiveBuffer<EventEnvelope>(limits);
    const listener = (envelopes: ReadonlyArray<EventEnvelope>) =>
      Effect.forEach(
        envelopes,
        (envelope) => (matches(envelope) ? buffer.offer(envelope) : Effect.void),
        { discard: true },
      );
    yield* Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    );
    return { stream: buffer.stream, failed: buffer.failed } satisfies LiveFeed<EventEnvelope>;
  });

  return EventSink.of({
    commit,
    recordRejection,
    receipt,
    headSequence,
    replayBounds,
    pruneHistory,
    readAfter,
    live,
  });
});

export const layer = Layer.effect(EventSink, make);
