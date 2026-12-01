import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { runtimeStatePath } from "@toolspell/shared/runtimeState";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as HomeLock from "../persistence/HomeLock.ts";
import { layerAuth } from "../server.ts";
import { pairCommand } from "./pair.ts";

describe("toolspell pair", () => {
  // Not `it.layer`: its shared memo map would hand every case the first case's auth layer.
  it.effect.each([
    { mode: "web", host: "127.0.0.1", prints: true },
    { mode: "desktop", host: "0.0.0.0", prints: true },
    { mode: "desktop", host: "127.0.0.1", prints: false },
  ] as const)("beside a $mode server on $host prints a link: $prints", (row) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-cli-pair-" });
      const stateDir = path.join(homeDir, "userdata");
      const config = ServerConfig.layerTest({
        homeDir,
        stateDir,
        databasePath: path.join(stateDir, "state.sqlite"),
        secretsDir: path.join(stateDir, "secrets"),
      });
      // A server on the home: its storage and key exist, it holds the lock and has a record.
      yield* EnvironmentAuth.EnvironmentAuth.pipe(
        Effect.provide(layerAuth.pipe(Layer.provide(config))),
      );
      yield* Layer.build(HomeLock.layer.pipe(Layer.provide(config)));
      yield* fs.writeFileString(
        runtimeStatePath(stateDir),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          origin: "http://127.0.0.1:1",
          webOrigin: "http://127.0.0.1:1",
          mode: row.mode,
          host: row.host,
          startedAt: "2026-12-01T00:00:00.000Z",
        }),
      );

      const result = yield* Command.runWith(pairCommand, { version: "0.0.0-test" })([
        "--home-dir",
        homeDir,
      ]).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        Effect.result,
      );
      const printed = (yield* TestConsole.logLines).join("\n");
      if (row.prints) {
        assert.include(printed, "pairingUrl: http://127.0.0.1:1/pair#token=");
      } else {
        assert.include(
          result._tag === "Failure" ? result.failure.message : "",
          "takes no pairing links",
        );
        assert.notInclude(printed, "pairingUrl:");
        // A refusal prints its message and no stack: the CLI renders it and the runtime stays quiet.
        assert.include((yield* TestConsole.errorLines).join("\n"), "takes no pairing links");
        assert.strictEqual(
          result._tag === "Failure" ? Runtime.getErrorReported(result.failure) : true,
          false,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
