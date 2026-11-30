// @effect-diagnostics nodeBuiltinImport:off -- the lock probe opens the SQLite lock file natively.
// Adapted from T3 Code (MIT): apps/server/src/serverRuntimeState.ts and serverOwnership.ts.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The record a running server keeps in its state directory, so `pair` and launchers find it. */
export const RunningServer = Schema.Struct({
  version: Schema.Literal(1),
  pid: Schema.Int,
  /** Where the server listens. */
  origin: Schema.String,
  /** What a browser opens: Vite in dev, which proxies to the server. */
  webOrigin: Schema.String,
  startedAt: Schema.String,
});
export type RunningServer = typeof RunningServer.Type;

const decodeRunningServer = Schema.decodeUnknownOption(Schema.fromJsonString(RunningServer));

export const runtimeStatePath = (stateDir: string) =>
  NodePath.join(stateDir, "server-runtime.json");

export const homeLockPath = (stateDir: string) => NodePath.join(stateDir, "server.lock.sqlite");

const SQLITE_BUSY = 5;

/** Whether SQLite refused a lock because another connection holds it. */
export const isSqliteBusy = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "errcode" in cause &&
  cause.errcode === SQLITE_BUSY;

/**
 * Whether a server holds this home's lock. The read-only open never creates the file, and its read
 * lock lasts one statement; a server taking the lock in that moment waits it out.
 */
const isHomeLockHeld = (stateDir: string) => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(homeLockPath(stateDir), { readOnly: true });
    db.exec("SELECT 1 FROM sqlite_schema");
    return false;
  } catch (cause) {
    return isSqliteBusy(cause);
  } finally {
    db?.close();
  }
};

/** Signal 0 only probes; EPERM means the process exists under another user. */
const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * The server that holds this home, from the file it writes while running. A record counts only
 * while its process lives and a server holds the home lock: a dead server's PID can be reused, and
 * a new server holds the lock before it replaces the record, or all run if writing it failed.
 */
export const readRunningServer = Effect.fn("runtimeState.readRunningServer")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(runtimeStatePath(stateDir)).pipe(Effect.option);
  return Option.filter(
    Option.flatMap(text, decodeRunningServer),
    (server) => server.pid > 0 && isProcessAlive(server.pid) && isHomeLockHeld(stateDir),
  );
});
