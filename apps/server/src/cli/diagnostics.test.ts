import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@toolspell/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as HomeLock from "../persistence/HomeLock.ts";
import * as RuntimeState from "../persistence/RuntimeState.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { doctorCommand } from "./doctor.ts";
import { statusCommand } from "./status.ts";
import { traceCommand } from "./trace.ts";

const options = { version: "0.0.0-test" };
const commands = {
  status: Command.runWith(statusCommand, options),
  doctor: Command.runWith(doctorCommand, options),
  trace: Command.runWith(traceCommand, options),
};

/** Runs `toolspell <command> <args>` and returns what it printed. Reads no environment. */
const cli = (command: keyof typeof commands, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const printedBefore = (yield* TestConsole.logLines).length;
    yield* commands[command](args);
    return (yield* TestConsole.logLines).slice(printedBefore).join("\n");
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));

const makeHome = Effect.fn("test.makeHome")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-cli-diagnostics-" });
  const stateDir = path.join(homeDir, "userdata");
  const config = ServerConfig.layerTest({
    // The CLI's own version, so the commands see no version mismatch.
    version: packageJson.version,
    homeDir,
    stateDir,
    databasePath: path.join(stateDir, "state.sqlite"),
    traceFilePath: path.join(stateDir, "logs", "server.trace.ndjson"),
  });
  return { homeDir, stateDir, config, flags: ["--home-dir", homeDir] };
});

describe("diagnostic commands", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("status tells whether a server runs on the home, and its version", () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        assert.include(
          yield* cli("status", home.flags),
          `No Toolspell server is running on ${home.homeDir}.`,
        );

        const running = yield* Scope.make();
        yield* Layer.buildWithScope(
          RuntimeState.layer.pipe(Layer.provide(HomeLock.layer), Layer.provide(home.config)),
          running,
        );
        const text = yield* cli("status", home.flags);
        assert.include(
          text,
          `Toolspell server ${packageJson.version} is running on ${home.homeDir}.`,
        );
        assert.include(text, `PID ${process.pid}`);
        const json = JSON.parse(yield* cli("status", [...home.flags, "--json"]));
        assert.deepInclude(json.running, { pid: process.pid, version: packageJson.version });
        yield* Scope.close(running, Exit.void);
        assert.isNull(JSON.parse(yield* cli("status", [...home.flags, "--json"])).running);
      }).pipe(Effect.scoped),
    );

    it.effect("doctor reports the home and reclaims space only while no server runs", () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        const fs = yield* FileSystem.FileSystem;
        const databasePath = `${home.stateDir}/state.sqlite`;
        // A database made before automatic shrinking, with a side effect that failed for good.
        yield* fs.makeDirectory(home.stateDir, { recursive: true });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE legacy_marker (id INTEGER)`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO outbox (
              entity, type, payload, status, attempt_count, available_at, last_error,
              created_at, updated_at, completed_at
            )
            VALUES ('job:j1', 'job.cancel', '{}', 'failed', 5, 0, 'x', 0, 0, 0)
          `;
        }).pipe(Effect.provide(Sqlite.layer.pipe(Layer.provide(home.config))));

        const report = yield* cli("doctor", [...home.flags, "--dry-run"]);
        assert.include(report, "Server: not running.");
        assert.include(report, "Side effects that failed every attempt: 1.");
        assert.include(report, "Reclaim database space (recommended)");
        assert.include(report, "Dry run: nothing changed.");

        // A running server holds the home, so the repair refuses and changes nothing.
        const running = yield* Scope.make();
        yield* Layer.buildWithScope(HomeLock.layer.pipe(Layer.provide(home.config)), running);
        const refused = yield* Effect.exit(cli("doctor", [...home.flags, "--fix"]));
        assert.isTrue(Exit.isFailure(refused));
        yield* Scope.close(running, Exit.void);

        assert.include(yield* cli("doctor", [...home.flags, "--fix"]), "Done:");
        assert.include(yield* cli("doctor", home.flags), "Nothing to repair.");
      }).pipe(Effect.scoped),
    );

    it.effect("trace summary counts spans by name across rotated files, within a window", () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        const fs = yield* FileSystem.FileSystem;
        const logs = `${home.stateDir}/logs`;
        yield* fs.makeDirectory(logs, { recursive: true });
        const minute = 60_000_000_000n;
        const line = (name: string, endMinute: bigint, durationMs: number, exit: string) =>
          JSON.stringify({
            name,
            durationMs,
            endTimeUnixNano: String(endMinute * minute),
            exit: { _tag: exit },
          });
        // Past the default file limit, as a server run with a higher one keeps it.
        yield* fs.writeFileString(
          `${logs}/server.trace.ndjson.11`,
          `${line("ws.rpc.commands.dispatch", 1n, 4, "Success")}\nnot json\n`,
        );
        yield* fs.writeFileString(
          `${logs}/server.trace.ndjson`,
          [
            line("ws.rpc.commands.dispatch", 10n, 8, "Failure"),
            line("EffectWorker.handle", 10n, 1500, "Success"),
            // A client's span, with the OTLP error status.
            JSON.stringify({
              name: "web.render",
              durationMs: 2,
              endTimeUnixNano: String(10n * minute),
              status: { code: 2 },
            }),
          ].join("\n"),
        );

        const all = yield* cli("trace", ["summary", ...home.flags]);
        assert.include(all, "4 spans ended");
        assert.include(all, "Skipped 1 line that is not a span.");
        assert.match(all, /ws\.rpc\.commands\.dispatch\s+2\s+0\.2\s+4ms\s+8ms\s+8ms\s+0\s+1/);
        assert.match(all, /EffectWorker\.handle\s+1\s+0\.1\s+1\.5s/);
        assert.match(all, /web\.render\s+1\s.*\s1$/m);

        yield* TestClock.setTime(Number((11n * minute) / 1_000_000n));
        const recent = yield* cli("trace", ["summary", ...home.flags, "--since", "5m"]);
        assert.include(recent, "3 spans ended");
        assert.include(
          yield* cli("trace", ["summary", ...home.flags, "--limit", "1"]),
          "2 more span names. Use --limit to show more.",
        );
      }).pipe(Effect.scoped),
    );
  });
});
