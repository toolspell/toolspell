// Adapted from T3 Code (MIT): apps/server/src/persistence/Migrations.ts.
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@toolspell/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import Migration0001 from "./Migrations/001_Initial.ts";

export type MigrationEntry = readonly [
  id: number,
  name: string,
  migration: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
];

// Until the first release, edit `001_Initial` in place; after it, add a file per migration and
// never edit a shipped one. Ids run in order, and the manifest test keeps files and list in step.
export const migrationEntries: ReadonlyArray<MigrationEntry> = [[1, "Initial", Migration0001]];

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

const loaderThrough = (entries: ReadonlyArray<MigrationEntry>, throughId: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      entries
        .filter(([id]) => id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

/** The highest migration id the database recorded; 0 for a new database. */
const latestRecordedId = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (ledger.length === 0) return 0;
  const rows = yield* sql<{
    readonly id: number | null;
  }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
  return rows[0]?.id ?? 0;
});

// Mirrors the Migrator, which runs only ids above the highest recorded.
export const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* (
  entries: ReadonlyArray<MigrationEntry> = migrationEntries,
) {
  const latest = yield* latestRecordedId;
  return entries.some(([id]) => id > latest);
});

const run = Migrator.make({});

// The desktop app reads these lines to wait past its readiness budget, and a server it runs
// inherits the user's log level, so they print at any level.
const migrationMarker = <A, E, R>(log: Effect.Effect<A, E, R>) =>
  Effect.provideService(log, References.MinimumLogLevel, "Info");

/**
 * Runs the pending migrations, one transaction each: an index build on a large database can take
 * minutes, and a restart then resumes after the last finished one instead of rolling all back.
 * Returns the migrations it ran.
 */
export const runMigrations = Effect.fn("runMigrations")(function* (
  entries: ReadonlyArray<MigrationEntry> = migrationEntries,
) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const sql = yield* SqlClient.SqlClient;
  const latest = yield* latestRecordedId;
  const pending = entries.filter(([id]) => id > latest);
  if (pending.length > 0) yield* migrationMarker(Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE));
  const executed: Array<readonly [id: number, name: string]> = [];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      const step = { current: index + 1, total: pending.length };
      if (Option.isSome(progress)) yield* Ref.set(progress.value.current, step);
      // A new database is not an upgrade; only an existing one reports its steps.
      if (latest > 0) {
        yield* Effect.log(
          `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${step.current} of ${step.total})`,
        ).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${step.current} of ${step.total}`,
          }),
          migrationMarker,
        );
      }
      executed.push(...(yield* run({ loader: loaderThrough(entries, id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executed.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(
        Effect.annotateLogs({ migrations }),
        migrationMarker,
      );

  // Without a recorded or a run migration, the ledger table does not exist yet.
  if (latest === 0 && executed.length === 0) return executed;
  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const manifestNames = new Map<number, string>(entries.map(([id, name]) => [id, name]));
  const divergent = recorded.flatMap((row) => {
    const expected = manifestNames.get(row.migration_id);
    if (expected === undefined) return [`${row.migration_id}:${row.name} (unknown to this build)`];
    return expected === row.name
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return executed;
});
