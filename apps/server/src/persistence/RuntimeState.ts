// Adapted from T3 Code's apps/server/src/serverRuntimeState.ts (MIT).
import { writeFileStringAtomically } from "@toolspell/shared/atomicWrite";
import { readRunningServer, RunningServer, runtimeStatePath } from "@toolspell/shared/runtimeState";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CliError } from "effect/cli";

import { ServerConfig } from "../config.ts";

const encodeRunningServer = Schema.encodeEffect(Schema.fromJsonString(RunningServer));

class NoRunningServerError extends Schema.TaggedError<NoRunningServerError>()(
  "NoRunningServerError",
  { homeDir: Schema.String },
) {
  override get message() {
    return `No running Toolspell server uses ${this.homeDir}. Start one there first, or pass --home-dir.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const listenerOrigin = (host: string, port: number) => {
  const reachable = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${reachable.includes(":") ? `[${reachable}]` : reachable}:${port}`;
};

/** The server that holds this home, for `pair`. */
export const findRunning = Effect.fn("RuntimeState.findRunning")(function* () {
  const config = yield* ServerConfig;
  const running = yield* readRunningServer(config.stateDir);
  if (Option.isNone(running)) return yield* new NoRunningServerError({ homeDir: config.homeDir });
  return running.value;
});

/**
 * Records this server in its home while it runs, so `pair` finds its origins. Build it only after
 * the home lock, so the file always belongs to the lock holder.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const file = runtimeStatePath(config.stateDir);
    const record: RunningServer = {
      version: 1,
      pid: process.pid,
      origin: listenerOrigin(config.host, config.port),
      webOrigin: config.webOrigin,
      mode: config.mode,
      host: config.host,
      startedAt: DateTime.formatIso(yield* DateTime.now),
      serverVersion: config.version,
    };
    const publish = Effect.gen(function* () {
      const json = yield* encodeRunningServer(record).pipe(Effect.orDie);
      // The shared writer follows links; this record must stay the file shutdown removes.
      const linked = yield* fs.lstat(file).pipe(
        Effect.map((info) => info.type === "SymbolicLink"),
        Effect.orElseSucceed(() => false),
      );
      if (linked) yield* fs.remove(file);
      yield* writeFileStringAtomically({ filePath: file, contents: `${json}\n` });
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.logWarning("Could not record the running server; pair will not find it.", cause),
      }),
    );
    yield* Effect.acquireRelease(publish, () =>
      fs.remove(file, { force: true }).pipe(Effect.ignore),
    );
  }),
);
