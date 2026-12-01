// Adapted from T3 Code (MIT): apps/server/src/persistence/DatabaseStorage.ts and the prune worker
// in apps/server/src/orchestration-v2/EffectOutbox.ts.
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as EffectOutbox from "../core/EffectOutbox.ts";
import * as EventSink from "../core/EventSink.ts";

// Bounds each reclaim pass to about a minute of churn.
const RECLAIM_PAGES_PER_PASS = 1024;
const RECLAIM_INTERVAL = Duration.minutes(1);
const RETENTION_INTERVAL = Duration.hours(1);
// Startup has enough to do; maintenance waits a moment.
const FIRST_PASS_DELAY = Duration.minutes(1);

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Returns free pages to the filesystem, a bounded number per pass. */
    readonly reclaim: Effect.Effect<void>;
    /** Deletes rows past their retention: settled outbox rows, old events and receipts, ended auth. */
    readonly retain: Effect.Effect<void>;
  }
>()("toolspell/persistence/DatabaseStorage") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const outbox = yield* EffectOutbox.EffectOutbox;
  const events = yield* EventSink.EventSink;
  const grants = yield* PairingGrantStore.PairingGrantStore;
  const sessions = yield* SessionStore.SessionStore;
  // Only a VACUUM changes it, and only a new database gets one.
  const incremental = (yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`).some(
    (row) => row.auto_vacuum === 2,
  );

  const reclaim = Effect.suspend(() => {
    let page = 0;
    return Effect.gen(function* () {
      if (!incremental) return;
      // Each statement frees one page; the loop yields between them so commits go first.
      for (; page < RECLAIM_PAGES_PER_PASS; page++) {
        const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        if ((free[0]?.freelist_count ?? 0) === 0) break;
        yield* sql`PRAGMA incremental_vacuum(1)`;
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.ensuring(Effect.suspend(() => Effect.annotateCurrentSpan("db.reclaimed_pages", page))),
      Effect.catch((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
      // The pass owns the span; a span per page's two statements would flood the trace file.
      Effect.withTracerEnabled(false),
      Effect.withSpan("DatabaseStorage.reclaim"),
    );
  });

  const retain = Effect.gen(function* () {
    const deleted = {
      outbox: yield* outbox.pruneSettled,
      ...(yield* events.pruneHistory),
      pairingGrants: yield* grants.pruneEnded,
      sessions: yield* sessions.pruneEnded,
    };
    if (Object.values(deleted).some((count) => count > 0)) {
      yield* Effect.logInfo("Pruned settled records", deleted);
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Database retention pass failed", { cause })),
    Effect.withSpan("DatabaseStorage.retain"),
  );

  const every = (interval: Duration.Duration, pass: Effect.Effect<void>) =>
    Effect.sleep(FIRST_PASS_DELAY).pipe(
      Effect.andThen(pass.pipe(Effect.repeat(Schedule.spaced(interval)))),
      Effect.forkScoped,
    );
  yield* every(RETENTION_INTERVAL, retain);
  yield* every(RECLAIM_INTERVAL, reclaim);

  return DatabaseStorage.of({ reclaim, retain });
});

/** Runs retention every hour and reclaims free pages every minute, from a minute after start. */
export const layer = Layer.effect(DatabaseStorage, make);
