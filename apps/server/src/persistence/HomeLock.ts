// @effect-diagnostics nodeBuiltinImport:off - the lock is a native SQLite handle held for the server's lifetime.
// Adapted from T3 Code's apps/server/src/serverOwnership.ts (MIT).
import { SERVER_EXIT_CODE_HOME_IN_USE } from "@toolspell/contracts/desktop";
import { homeLockPath, isSqliteBusy } from "@toolspell/shared/runtimeState";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import { ServerConfig } from "../config.ts";

class HomeInUseError extends Schema.TaggedError<HomeInUseError>()("HomeInUseError", {
  stateDir: Schema.String,
}) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_HOME_IN_USE;

  override get message() {
    return `Another Toolspell server is using ${this.stateDir}. Stop it or pass another --home-dir.`;
  }
}

class HomeLockError extends Schema.TaggedError<HomeLockError>()("HomeLockError", {
  lockPath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Could not open the home lock at ${this.lockPath}.`;
  }
}

// How long taking the lock waits for a passing reader such as `isHomeLockHeld`. A server that holds
// the lock never lets go, so a second server still fails, just this much later.
const BUSY_WAIT_MS = 1000;

/**
 * One server per home: two would both run the outbox and start every job twice. The lock is an
 * exclusive transaction on a file that holds no data, which the OS releases when the process
 * exits, even by SIGKILL. Never delete the file, or a new server would lock a fresh one while the
 * old server still holds the unlinked one.
 */
export const hold = Effect.fn("HomeLock.hold")(function* () {
  const config = yield* ServerConfig;
  if (config.databasePath === ":memory:") return;
  const lockPath = homeLockPath(config.stateDir);
  yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        NodeFS.mkdirSync(config.stateDir, { recursive: true });
        const db = new NodeSqlite.DatabaseSync(lockPath, { timeout: BUSY_WAIT_MS });
        try {
          db.exec("BEGIN EXCLUSIVE");
          return db;
        } catch (error) {
          db.close();
          throw error;
        }
      },
      catch: (cause) =>
        isSqliteBusy(cause)
          ? new HomeInUseError({ stateDir: config.stateDir })
          : new HomeLockError({ lockPath, cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  );
});

/** Holds the lock while the layer lives: the server's, or a CLI's that changes a home without one. */
export const layer = Layer.effectDiscard(hold());
