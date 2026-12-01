// Adapted from T3 Code (MIT): apps/server/src/orchestration-v2/EffectOutbox.ts (pruneSettled).
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as SqlError from "effect/sql/SqlError";

/**
 * How long a settled row stays: an outbox effect that succeeded, a command receipt, an ended
 * session or pairing link. Receipts answer retries, which come within minutes.
 */
export const SETTLED_RETENTION = Duration.days(7);
export const PRUNE_BATCH_SIZE = 500;

/** Rows settled before this time are due. */
export const settledCutoff = Effect.map(
  Clock.currentTimeMillis,
  (now) => now - Duration.toMillis(SETTLED_RETENTION),
);

/**
 * Repeats a `DELETE ... LIMIT PRUNE_BATCH_SIZE RETURNING` until a batch comes back short, and
 * returns how many rows went. Separate statements release the write lock between batches.
 * Untraced: the caller's span covers the pass.
 */
export const deleteInBatches = Effect.fnUntraced(function* (
  batch: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
) {
  let deleted = 0;
  while (true) {
    const count = (yield* batch).length;
    deleted += count;
    if (count < PRUNE_BATCH_SIZE) return deleted;
    yield* Effect.yieldNow;
  }
});
