// Adapted from T3 Code (MIT): apps/server/src/persistence/Migrations.test.ts.
// @effect-diagnostics nodeBuiltinImport:off -- formats log lines the way the server's stdout does.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DatabaseMigrationProgress as Progress } from "@toolspell/contracts";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  databaseMigrationProgress,
} from "@toolspell/shared/databaseMigrationLog";
import * as NodeSqliteClient from "@toolspell/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeUtil from "node:util";

import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  hasPendingMigrations,
  migrationEntries,
  migrationManifest,
  runMigrations,
  type MigrationEntry,
} from "./Migrations.ts";

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const createTable = (name: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE TABLE ${name} (id INTEGER)`));

// What a later build adds: two more steps on top of today's migrations.
const upgraded: ReadonlyArray<MigrationEntry> = [
  ...migrationEntries,
  [2, "Second", createTable("second")],
  [3, "Third", createTable("third")],
];
const upgradedManifest = upgraded.map(([id, name]) => [id, name] as const);

const memory = NodeSqliteClient.layer({ filename: ":memory:" });

describe("runMigrations", () => {
  it.effect("upgrades step by step with progress, then rechecks without a write", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
      assert.isTrue(yield* hasPendingMigrations(upgraded));

      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const parsedSteps: Array<Progress | null> = [];
      let output = "";
      // Records, at each progress line, the page's value and what the desktop app reads.
      const recorder = Logger.make((options) => {
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          parsedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      const ran = yield* runMigrations(upgraded).pipe(
        Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        Effect.provide(Logger.layer([Logger.defaultLogger, recorder])),
        // A desktop run inherits the user's level; the lines it waits on must print at any level.
        Effect.provideService(References.MinimumLogLevel, "Error"),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            output += `${NodeUtil.format(...args)}\n`;
          },
        }),
      );

      assert.deepStrictEqual(ran, [
        [2, "Second"],
        [3, "Third"],
      ]);
      assert.deepStrictEqual(steps, [
        { current: 1, total: 2 },
        { current: 2, total: 2 },
      ]);
      assert.deepStrictEqual(parsedSteps, steps);
      // The finished line follows, so the desktop app stops showing an upgrade.
      assert.isNull(databaseMigrationProgress(output));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, upgradedManifest);

      // A CLI beside a server opens its database; with nothing pending it must not take the lock.
      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingMigrations(upgraded));
      assert.deepStrictEqual(yield* runMigrations(upgraded), []);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const current = yield* Ref.make<Progress | null>(null);
      const failing: ReadonlyArray<MigrationEntry> = [
        ...migrationEntries,
        [2, "Second", createTable("second")],
        // The table exists already, so this step fails.
        [3, "Third", createTable("second")],
      ];
      const exit = yield* Effect.exit(
        runMigrations(failing).pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, [...migrationManifest, [2, "Second"]]);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("still starts after a newer build recorded a later migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (99, 'Newer')`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(memory)),
  );
});

it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
