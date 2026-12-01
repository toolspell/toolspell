import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@toolspell/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as HomeLock from "./HomeLock.ts";
import { migrationManifest } from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";

/** A fresh home on disk, and its config. */
const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-sqlite-" });
  const databasePath = path.join(stateDir, "state.sqlite");
  return { databasePath, config: ServerConfig.layerTest({ stateDir, databasePath }) };
});

const tableCount = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name != 'sqlite_sequence'
  `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
);

const recordedMigrations = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `.pipe(Effect.map((rows) => rows.map((row) => [row.migration_id, row.name] as const))),
);

const readPragmas = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const names = [
    "auto_vacuum",
    "journal_mode",
    "foreign_keys",
    "synchronous",
    "checkpoint_fullfsync",
    "temp_store",
    "journal_size_limit",
  ];
  const rows = yield* Effect.forEach(names, (name) =>
    sql.unsafe<Record<string, unknown>>(`PRAGMA ${name}`),
  );
  return Object.assign({}, ...rows.map(([row]) => row));
});

describe("SQLite setup", () => {
  it.effect("a new database file gets every pragma before its first table", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-sqlite-" });
      const database = Sqlite.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest({ stateDir, databasePath: path.join(stateDir, "state.sqlite") }),
        ),
        Layer.provide(NodeServices.layer),
      );
      const expected = {
        auto_vacuum: 2, // INCREMENTAL
        journal_mode: "wal",
        foreign_keys: 1,
        synchronous: 1, // NORMAL
        checkpoint_fullfsync: 1,
        temp_store: 2, // MEMORY
        journal_size_limit: 128 * 1024 * 1024,
      };
      assert.deepStrictEqual(yield* readPragmas.pipe(Effect.provide(database)), expected);
      // Most pragmas belong to the connection, so reopening the file must set them again.
      assert.deepStrictEqual(yield* readPragmas.pipe(Effect.provide(database)), expected);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a file that is not a database fails with the steps to recover", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* makeHome;
      yield* fs.writeFileString(home.databasePath, "not a database ".repeat(512));
      const error = yield* Layer.build(Sqlite.layer.pipe(Layer.provide(home.config))).pipe(
        Effect.scoped,
        Effect.flip,
      );
      assert.strictEqual(error._tag, "SqlError");
      assert.include(error.message, `The Toolspell database at ${home.databasePath} is damaged`);
      assert.include(error.message, "any -wal and -shm files");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "a command beside a server sets up and migrates only while no server holds the home",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome;
        const besideServer = Sqlite.layerBesideServer.pipe(Layer.provide(home.config));
        const holdHome = Layer.build(HomeLock.layer.pipe(Layer.provide(home.config)));
        const unmigrated = NodeSqliteClient.layer({ filename: home.databasePath });

        // A server holds the home, so the schema it runs on stays as it is.
        const refused = yield* Effect.scoped(
          Effect.andThen(holdHome, Layer.build(besideServer).pipe(Effect.scoped, Effect.flip)),
        );
        assert.strictEqual(refused._tag, "ServerOwnsDatabaseError");
        assert.strictEqual(yield* tableCount.pipe(Effect.provide(unmigrated)), 0);
        assert.include(yield* readPragmas.pipe(Effect.provide(unmigrated)), {
          journal_mode: "delete",
          auto_vacuum: 0,
        });

        // With none running, the command migrates under the home lock, and lets go of it after.
        const migrated = yield* recordedMigrations.pipe(Effect.provide(besideServer));
        assert.deepStrictEqual(migrated, migrationManifest);
        yield* Effect.scoped(holdHome);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
