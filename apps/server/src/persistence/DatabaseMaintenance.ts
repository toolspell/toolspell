// Adapted from T3 Code (MIT): apps/server/src/persistence/DatabaseMaintenance.ts.
import * as NodeSqliteClient from "@toolspell/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { CliError } from "effect/cli";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations } from "./Migrations.ts";

/** Free space worth a full rewrite; retention reclaims smaller amounts as the server runs. */
export const COMPACTION_RECOMMENDED_BYTES = 1024 ** 3;

export class DatabaseMissingError extends Schema.TaggedError<DatabaseMissingError>()(
  "DatabaseMissingError",
  { path: Schema.String },
) {
  override get message() {
    return `No Toolspell database exists at ${this.path}. Pass the server's --home-dir.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class DatabaseInspectError extends Schema.TaggedError<DatabaseInspectError>()(
  "DatabaseInspectError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not read the database at ${this.path}. Check that this user can open it.`;
  }
}

export class DatabaseCompactError extends Schema.TaggedError<DatabaseCompactError>()(
  "DatabaseCompactError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not compact the database at ${this.path}. Check that enough disk space is free.`;
  }
}

export interface DatabaseStatus {
  readonly databaseBytes: number;
  readonly reclaimableBytes: number;
  readonly incrementalVacuumEnabled: boolean;
  /** A newer Toolspell than the one that last opened it would migrate it. */
  readonly pendingMigrations: boolean;
  readonly failedOutboxEffects: number;
}

export class DatabaseMaintenance extends Context.Service<
  DatabaseMaintenance,
  {
    /** Reads, never writes: safe beside a running server. */
    readonly inspect: (
      databasePath: string,
    ) => Effect.Effect<DatabaseStatus, DatabaseMissingError | DatabaseInspectError>;
    /**
     * Rewrites the database without free pages, into incremental auto_vacuum. The caller holds the
     * home lock, so no server opens the file meanwhile.
     */
    readonly compact: (
      databasePath: string,
    ) => Effect.Effect<
      { readonly beforeBytes: number; readonly afterBytes: number },
      DatabaseMissingError | DatabaseCompactError
    >;
  }
>()("toolspell/persistence/DatabaseMaintenance") {}

const readStatus = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pages = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
  const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
  const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  const outbox = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name = 'outbox'
  `;
  const failed =
    outbox[0]?.count === 1
      ? yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM outbox WHERE status = 'failed'
        `
      : [];
  const pageSize = size[0]?.page_size ?? 0;
  return {
    databaseBytes: (pages[0]?.page_count ?? 0) * pageSize,
    reclaimableBytes: (free[0]?.freelist_count ?? 0) * pageSize,
    incrementalVacuumEnabled: mode[0]?.auto_vacuum === 2,
    pendingMigrations: yield* hasPendingMigrations(),
    failedOutboxEffects: failed[0]?.count ?? 0,
  };
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const locate = Effect.fn("DatabaseMaintenance.locate")(function* (databasePath: string) {
    if (!(yield* fs.exists(databasePath).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new DatabaseMissingError({ path: databasePath });
    }
  });
  const sizeOf = (databasePath: string) =>
    fs.stat(databasePath).pipe(Effect.map((info) => Number(info.size)));

  const inspect = Effect.fn("DatabaseMaintenance.inspect")(function* (databasePath: string) {
    yield* locate(databasePath);
    return yield* readStatus.pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })),
      Effect.mapError((cause) => new DatabaseInspectError({ path: databasePath, cause })),
    );
  });

  const compact = Effect.fn("DatabaseMaintenance.compact")(function* (databasePath: string) {
    yield* locate(databasePath);
    return yield* Effect.gen(function* () {
      const beforeBytes = yield* sizeOf(databasePath);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Only a VACUUM switches an existing database to incremental auto_vacuum.
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
        yield* sql`VACUUM`;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
      return { beforeBytes, afterBytes: yield* sizeOf(databasePath) };
    }).pipe(Effect.mapError((cause) => new DatabaseCompactError({ path: databasePath, cause })));
  });

  return DatabaseMaintenance.of({ inspect, compact });
});

export const layer = Layer.effect(DatabaseMaintenance, make);
