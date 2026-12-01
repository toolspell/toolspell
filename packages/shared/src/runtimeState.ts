// @effect-diagnostics nodeBuiltinImport:off -- the lock probe opens the SQLite lock file natively.
// Adapted from T3 Code (MIT): apps/server/src/serverRuntimeState.ts and serverOwnership.ts.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The record a running server keeps in its state directory, so `pair` and launchers find it.
 * Pre-alpha, it changes in place: an older record does not decode, so `pair` and `status` report
 * no running server until that server restarts.
 */
export const RunningServer = Schema.Struct({
  version: Schema.Literal(1),
  pid: Schema.Int,
  /** Where the server listens. */
  origin: Schema.String,
  /** What a browser opens: Vite in dev, which proxies to the server. */
  webOrigin: Schema.String,
  /** With `host`, decides the server's auth policy, which `pair` follows. */
  mode: Schema.Literals(["web", "desktop"]),
  /** The interface the server binds. */
  host: Schema.String,
  startedAt: Schema.String,
  serverVersion: Schema.optional(Schema.String),
});
export type RunningServer = typeof RunningServer.Type;

const decodeRunningServer = Schema.decodeUnknownOption(Schema.fromJsonString(RunningServer));

export interface HomeHost {
  /** Lazy: without HOME and a passwd entry (some containers) it throws, and a flag needs none. */
  readonly homedir: () => string;
  readonly platform: NodeJS.Platform;
  /** The source checkout the server runs from, or `undefined` for an installed build. */
  readonly checkout: () => string | undefined;
}

/**
 * The home a server uses for `--home-dir` or `TOOLSPELL_HOME`, with a leading `~` expanded.
 * Without one, a checkout uses its own dev home (as `vp run dev` does), so running it from source
 * can never open the live `~/.toolspell`. The OS account's home, not `HOME`: Windows keeps it in
 * USERPROFILE, and some services run without HOME.
 */
export const resolveHomeDir = (flag: string | undefined, host: HomeHost) => {
  const path = host.platform === "win32" ? NodePath.win32 : NodePath.posix;
  const raw = flag?.trim() ?? "";
  if (raw === "") return path.join(host.checkout() ?? host.homedir(), ".toolspell");
  if (raw === "~") return host.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(host.homedir(), raw.slice(2));
  return raw;
};

/** Where a server keeps its runtime state within its home. */
export const homeStateDir = (homeDir: string) => NodePath.join(homeDir, "userdata");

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
export const isHomeLockHeld = (stateDir: string) => {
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
