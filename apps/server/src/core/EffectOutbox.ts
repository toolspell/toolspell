// Adapted from T3 Code (MIT): apps/server/src/orchestration-v2/EffectOutbox.ts.
import { OutboxRetryRefusedError, type FailedOutboxEffect } from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { deleteInBatches, PRUNE_BATCH_SIZE, settledCutoff } from "../persistence/retention.ts";
import { effectEntity, OutboxEffect } from "./Decider.ts";

const encodeEffect = Schema.encodeEffect(Schema.fromJsonString(OutboxEffect));
const decodeEffect = Schema.decodeUnknownEffect(Schema.fromJsonString(OutboxEffect));

/** A row a worker holds the lease of. `attempt` counts this one. */
export interface ClaimedEffect {
  readonly id: number;
  readonly attempt: number;
  readonly effect: OutboxEffect;
}

export interface EffectOutboxShape {
  /** Queues effects. Call inside the transaction that records their intent, then `notify`. */
  readonly enqueue: (
    effects: ReadonlyArray<OutboxEffect>,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Wakes a worker waiting in `awaitAvailable`. */
  readonly notify: Effect.Effect<void>;
  readonly awaitAvailable: Effect.Effect<void>;
  /**
   * Leases the oldest available row whose entity has no earlier unfinished row. A row this build
   * cannot decode is failed on the way, so it stays visible without blocking its entity.
   */
  readonly claimNext: (
    workerId: string,
  ) => Effect.Effect<Option.Option<ClaimedEffect>, SqlError.SqlError>;
  readonly succeed: (id: number, workerId: string) => Effect.Effect<void, SqlError.SqlError>;
  /** Returns the row to pending, available again after `delayMillis`. */
  readonly retryLater: (
    id: number,
    workerId: string,
    error: string,
    delayMillis: number,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly fail: (
    id: number,
    workerId: string,
    error: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** When the next row becomes claimable; None when no row waits for its turn. */
  readonly nextClaimableAt: Effect.Effect<Option.Option<number>, SqlError.SqlError>;
  readonly runningCount: (workerId: string) => Effect.Effect<number, SqlError.SqlError>;
  /** Returns rows a stopped server held to pending. Run before the worker claims anything. */
  readonly requeueAbandoned: Effect.Effect<number, SqlError.SqlError>;
  readonly listFailed: Effect.Effect<ReadonlyArray<FailedOutboxEffect>, SqlError.SqlError>;
  /**
   * Gives a failed row a fresh round of attempts. False when no failed row has the id; refused
   * for the start of a job that has already finished, or an effect this build cannot decode,
   * which a retry would not run.
   */
  readonly retryFailed: (
    id: number,
  ) => Effect.Effect<boolean, OutboxRetryRefusedError | SqlError.SqlError>;
  /**
   * Deletes rows that succeeded longer than the retention ago, and returns how many. Failed rows
   * stay until an admin retries them, unless no retry can run them: the start of a finished job,
   * or an effect this build cannot decode.
   */
  readonly pruneSettled: Effect.Effect<number, SqlError.SqlError>;
}

export class EffectOutbox extends Context.Service<EffectOutbox, EffectOutboxShape>()(
  "toolspell/core/EffectOutbox",
) {}

interface ClaimRow {
  readonly id: number;
  readonly type: string;
  readonly payload: string;
  readonly attempt_count: number;
}

interface FailedRow {
  readonly id: number;
  readonly type: string;
  readonly entity: string;
  readonly attempt_count: number;
  readonly last_error: string | null;
  readonly created_at: number;
  readonly completed_at: number | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const available = yield* Queue.sliding<void>(1);
  const notify = Queue.offer(available, undefined).pipe(Effect.asVoid);

  // Later rows of an entity wait while an earlier one is pending, in a backoff included, or
  // running, so a cancel never overtakes the start it cancels.
  const claimable = sql`
    candidate.status = 'pending'
    AND NOT EXISTS (
      SELECT 1 FROM outbox AS active
      WHERE active.entity = candidate.entity
        AND active.status IN ('pending', 'running')
        AND (active.status = 'running' OR active.id < candidate.id)
    )
  `;

  const enqueue = Effect.fn("EffectOutbox.enqueue")(function* (
    effects: ReadonlyArray<OutboxEffect>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    for (const effect of effects) {
      const payload = yield* encodeEffect(effect).pipe(Effect.orDie);
      yield* sql`
        INSERT INTO outbox (
          entity, type, payload, status, attempt_count, available_at, created_at, updated_at
        )
        VALUES (${effectEntity(effect)}, ${effect.type}, ${payload}, 'pending', 0, ${now}, ${now}, ${now})
      `;
    }
  });

  // Untraced: each caller's span covers it.
  const settle = Effect.fnUntraced(function* (
    id: number,
    workerId: string,
    status: "pending" | "succeeded" | "failed",
    error: string | null,
    delayMillis = 0,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const completedAt = status === "pending" ? null : now;
    yield* sql`
      UPDATE outbox
      SET status = ${status}, lease_owner = NULL, last_error = ${error},
        available_at = ${now + delayMillis}, updated_at = ${now}, completed_at = ${completedAt}
      WHERE id = ${id} AND status = 'running' AND lease_owner = ${workerId}
    `;
    yield* notify;
  });

  const succeed = Effect.fn("EffectOutbox.succeed")(function* (id: number, workerId: string) {
    yield* settle(id, workerId, "succeeded", null);
  });

  const retryLater = Effect.fn("EffectOutbox.retryLater")(function* (
    id: number,
    workerId: string,
    error: string,
    delayMillis: number,
  ) {
    yield* settle(id, workerId, "pending", error, delayMillis);
  });

  const fail = Effect.fn("EffectOutbox.fail")(function* (
    id: number,
    workerId: string,
    error: string,
  ) {
    yield* settle(id, workerId, "failed", error);
  });

  // A claim and the failure of a row it cannot decode commit together, so a failed write never
  // leaves that row leased. None when no row is claimable; Some(None) after failing such a row.
  const claimOne = (workerId: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql<ClaimRow>`
          UPDATE outbox
          SET status = 'running', attempt_count = attempt_count + 1, lease_owner = ${workerId},
            updated_at = ${now}
          WHERE id = (
            SELECT candidate.id FROM outbox AS candidate
            WHERE ${claimable} AND candidate.available_at <= ${now}
            ORDER BY candidate.available_at, candidate.id
            LIMIT 1
          )
          RETURNING id, type, payload, attempt_count
        `;
        const row = rows[0];
        if (row === undefined) return Option.none<Option.Option<ClaimedEffect>>();
        const decoded = yield* Effect.exit(decodeEffect(row.payload));
        if (Exit.isSuccess(decoded)) {
          return Option.some(
            Option.some({ id: row.id, attempt: row.attempt_count, effect: decoded.value }),
          );
        }
        yield* Effect.logWarning(`Failing outbox row ${row.id}: this build cannot decode it`);
        yield* settle(
          row.id,
          workerId,
          "failed",
          `This server build cannot decode the ${row.type} effect.`,
        );
        return Option.some(Option.none<ClaimedEffect>());
      }),
    );

  // Untraced: idle workers poll it, and a span per empty claim would bury useful traces.
  const claimNext = Effect.fnUntraced(function* (workerId: string) {
    while (true) {
      const claimed = yield* claimOne(workerId);
      if (Option.isNone(claimed)) return Option.none<ClaimedEffect>();
      if (Option.isSome(claimed.value)) return claimed.value;
    }
  });

  const nextClaimableAt = sql<{ readonly available_at: number | null }>`
    SELECT MIN(candidate.available_at) AS available_at FROM outbox AS candidate WHERE ${claimable}
  `.pipe(
    Effect.map((rows) => Option.fromNullishOr(rows[0]?.available_at)),
    Effect.withSpan("EffectOutbox.nextClaimableAt"),
  );

  const runningCount = (workerId: string) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM outbox
      WHERE status = 'running' AND lease_owner = ${workerId}
    `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

  const requeueAbandoned = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ readonly id: number }>`
      UPDATE outbox SET status = 'pending', lease_owner = NULL, available_at = ${now},
        updated_at = ${now}
      WHERE status = 'running'
      RETURNING id
    `;
    return rows.length;
  }).pipe(Effect.withSpan("EffectOutbox.requeueAbandoned"));

  const listFailed = sql<FailedRow>`
    SELECT id, type, entity, attempt_count, last_error, created_at, completed_at
    FROM outbox WHERE status = 'failed' ORDER BY id
  `.pipe(
    Effect.map((rows) =>
      rows.map((row): FailedOutboxEffect => ({
        id: row.id,
        type: row.type,
        entity: row.entity,
        attempts: row.attempt_count,
        lastError: row.last_error,
        createdAt: row.created_at,
        failedAt: row.completed_at ?? row.created_at,
      })),
    ),
    Effect.withSpan("EffectOutbox.listFailed"),
  );

  // A failed start of a job that has finished; `retryFailed` refuses it, so no admin clears it.
  const unretryable = sql`
    status = 'failed' AND type = 'job.run' AND NOT EXISTS (
      SELECT 1 FROM jobs
      WHERE jobs.id = substr(outbox.entity, 5) AND jobs.status IN ('queued', 'running')
    )
  `;

  const retryFailed = Effect.fn("EffectOutbox.retryFailed")(function* (id: number) {
    const failed = yield* sql<{ readonly payload: string }>`
      SELECT payload FROM outbox WHERE id = ${id} AND status = 'failed'
    `;
    if (failed[0] === undefined) return false;
    const effect = yield* Effect.option(decodeEffect(failed[0].payload));
    if (Option.isNone(effect)) return yield* new OutboxRetryRefusedError({ id });
    const now = yield* Clock.currentTimeMillis;
    // One statement checks the job and resets the row, so a job that settles meanwhile wins.
    const rows = yield* sql<{ readonly id: number }>`
      UPDATE outbox
      SET status = 'pending', attempt_count = 0, available_at = ${now}, updated_at = ${now},
        completed_at = NULL
      WHERE id = ${id} AND status = 'failed' AND NOT (${unretryable})
      RETURNING id
    `;
    if (rows.length > 0) {
      yield* notify;
      return true;
    }
    // A concurrent retry may have moved the row on; refuse only a row that is still unretryable.
    const refused = yield* sql`
      SELECT 1 FROM outbox WHERE id = ${id} AND status = 'failed' AND (${unretryable})
    `;
    return refused.length > 0 && effect.value.type === "job.run"
      ? yield* new OutboxRetryRefusedError({ id, jobId: effect.value.jobId })
      : false;
  });

  const pruneSettled = Effect.gen(function* () {
    const cutoff = yield* settledCutoff;
    const settled = yield* deleteInBatches(sql`
      DELETE FROM outbox
      WHERE id IN (
        SELECT id FROM outbox
        WHERE completed_at < ${cutoff} AND (status = 'succeeded' OR (${unretryable}))
        LIMIT ${PRUNE_BATCH_SIZE}
      )
      RETURNING id
    `);
    // SQL cannot decode a payload, and `retryFailed` refuses these rows, so no admin clears them.
    let deleted = 0;
    let after = 0;
    while (true) {
      const page = yield* sql<{ readonly id: number; readonly payload: string }>`
        SELECT id, payload FROM outbox
        WHERE status = 'failed' AND completed_at < ${cutoff} AND id > ${after}
        ORDER BY id LIMIT ${PRUNE_BATCH_SIZE}
      `;
      const undecodable: Array<number> = [];
      for (const row of page) {
        if (Exit.isFailure(yield* Effect.exit(decodeEffect(row.payload)))) undecodable.push(row.id);
      }
      if (undecodable.length > 0) {
        deleted += (yield* sql`
          DELETE FROM outbox WHERE status = 'failed' AND id IN ${sql.in(undecodable)} RETURNING id
        `).length;
      }
      if (page.length < PRUNE_BATCH_SIZE) break;
      after = page[page.length - 1]!.id;
      yield* Effect.yieldNow;
    }
    return settled + deleted;
  }).pipe(Effect.withSpan("EffectOutbox.pruneSettled"));

  return EffectOutbox.of({
    enqueue,
    notify,
    awaitAvailable: Queue.take(available),
    claimNext,
    succeed,
    retryLater,
    fail,
    nextClaimableAt,
    runningCount,
    requeueAbandoned,
    listFailed,
    retryFailed,
    pruneSettled,
  });
});

export const layer = Layer.effect(EffectOutbox, make);
