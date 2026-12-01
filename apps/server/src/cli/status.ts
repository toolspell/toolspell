// Adapted from T3 Code (MIT): apps/server/src/cli/up.ts (statusCommand).
import { readRunningServer, type RunningServer } from "@toolspell/shared/runtimeState";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { ServerConfig } from "../config.ts";
import { homeDirFlag, jsonFlag, layerCommandConfig } from "./config.ts";

const versionNote = (server: RunningServer) =>
  server.serverVersion === undefined || server.serverVersion === packageJson.version
    ? []
    : [
        `  This CLI is ${packageJson.version}; commands that change the home go through the server or refuse to migrate its database.`,
      ];

const formatStatus = (home: string, traceFile: string, running: Option.Option<RunningServer>) =>
  Option.match(running, {
    onNone: () =>
      [`No Toolspell server is running on ${home}.`, `Trace file: ${traceFile}`].join("\n"),
    onSome: (server) =>
      [
        `Toolspell server ${server.serverVersion ?? "(version unknown)"} is running on ${home}.`,
        `  PID ${server.pid}, started ${server.startedAt}`,
        `  Listens on ${server.origin}`,
        `  Open ${server.webOrigin}`,
        ...versionNote(server),
        `Trace file: ${traceFile}`,
      ].join("\n"),
  });

const statusJson = (home: string, traceFile: string, running: Option.Option<RunningServer>) =>
  JSON.stringify(
    {
      home,
      cliVersion: packageJson.version,
      traceFile,
      running: Option.match(running, {
        onNone: () => null,
        onSome: (server) => ({
          pid: server.pid,
          version: server.serverVersion ?? null,
          origin: server.origin,
          webOrigin: server.webOrigin,
          startedAt: server.startedAt,
        }),
      }),
    },
    null,
    2,
  );

export const statusCommand = Command.make(
  "status",
  { homeDir: homeDirFlag, json: jsonFlag },
  (flags) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      // Only the runtime file and the home lock: no database, so it never waits on a busy one.
      const running = yield* readRunningServer(config.stateDir);
      if (!flags.json) {
        return yield* Console.log(formatStatus(config.homeDir, config.traceFilePath, running));
      }
      yield* Console.log(statusJson(config.homeDir, config.traceFilePath, running));
    }).pipe(Effect.provide(layerCommandConfig(flags.homeDir))),
).pipe(
  Command.withDescription("Show whether a server runs on this home, its version and origins."),
);
