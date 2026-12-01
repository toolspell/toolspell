// Adapted from T3 Code (MIT): apps/server/src/persistence/Sqlite.ts.
import * as NodeSqliteClient from "@toolspell/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { CliError } from "effect/cli";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as HomeLock from "./HomeLock.ts";
import { hasPendingMigrations, runMigrations } from "./Migrations.ts";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message() {
    return `A running Toolspell server owns ${this.stateDir}, and this command would change its database schema. Use the toolspell that matches the running server, or stop that server, then retry. The database was not changed.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const isDamagedDatabase = (error: SqlError.SqlError) => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff)) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
};

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (databasePath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The Toolspell database at ${databasePath} is damaged or is not a SQLite database, so Toolspell cannot start. To recover, quit Toolspell, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. Toolspell creates a new database on the next start.`,
    }),
  });

// Settings stored in the database file, so only the home's owner writes them.
const initializeDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA journal_mode = WAL`;
  const tables = yield* sql<{
    readonly count: number;
  }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
  if (tables[0]?.count === 0) {
    // Lets retention hand freed pages back with `PRAGMA incremental_vacuum` instead of an
    // offline VACUUM. Only a new database can switch, and only through a VACUUM once WAL
    // mode has written the header; on an empty file that takes no time.
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
    yield* sql`VACUUM`;
  }
});

const initializeAndMigrate = Effect.andThen(initializeDatabase, runMigrations());

// A CLI command beside a running server must not change the database that server runs on; with
// no server, it takes the home lock to set the database up, so none starts midway.
const initializeAndMigrateAsOwner = Effect.fn("Sqlite.initializeAndMigrateAsOwner")(function* () {
  // With nothing pending the owner already set the database up, and runMigrations only reads
  // the recorded history.
  if (!(yield* hasPendingMigrations())) return yield* runMigrations();
  yield* HomeLock.hold().pipe(
    Effect.catchTags({
      HomeInUseError: ({ stateDir }) => Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
    }),
  );
  return yield* initializeAndMigrate;
}, Effect.scoped);

const makeLayerSetup = <E, R>(initialize: Effect.Effect<unknown, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* sql`PRAGMA foreign_keys = ON`;
      // FULL fsyncs every event commit; NORMAL syncs at WAL checkpoints. An app crash loses
      // nothing; an OS crash or power loss can roll back commits since the last checkpoint.
      yield* sql`PRAGMA synchronous = NORMAL`;
      // macOS fsync leaves data in the drive cache; F_FULLFSYNC flushes it. Ignored elsewhere.
      yield* sql`PRAGMA checkpoint_fullfsync = ON`;
      // Keep statement journals and sort spills off the disk.
      yield* sql`PRAGMA temp_store = MEMORY`;
      // A checkpoint keeps the WAL file at its peak size while the connection stays open.
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
      yield* initialize;
    }).pipe(Effect.withSpan("Sqlite.setup")),
  );

const makeLayer = <E, R>(setup: Layer.Layer<never, E, R>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { databasePath } = yield* ServerConfig.ServerConfig;
      if (databasePath === ":memory:") {
        return Layer.provideMerge(setup, NodeSqliteClient.layer({ filename: databasePath }));
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      return Layer.provideMerge(
        setup,
        NodeSqliteClient.layer({
          filename: databasePath,
          readerWorker: true,
          // A slow disk then delays writes instead of freezing every client.
          writerWorker: true,
          spanAttributes: { "db.name": path.basename(databasePath) },
        }),
      ).pipe(
        Layer.catchTag("SqlError", (error) =>
          Layer.effect(
            SqlClient.SqlClient,
            Effect.fail(
              SqlError.isSqlError(error) && isDamagedDatabase(error)
                ? damagedDatabaseError(databasePath, error)
                : error,
            ),
          ),
        ),
      );
    }),
  );

/**
 * The SQLite client at the configured path, set up and migrated before anything else uses it.
 * For the home's owner: its server, or a CLI command that holds the home lock.
 */
export const layer = makeLayer(makeLayerSetup(initializeAndMigrate));

/** For CLI commands that may run beside a server: pending migrations run only while none does. */
export const layerBesideServer = makeLayer(makeLayerSetup(initializeAndMigrateAsOwner()));
