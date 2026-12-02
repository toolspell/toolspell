import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { outboxCommand } from "./outbox.ts";

/** Runs `toolspell outbox <args>` and returns what it printed. Reads no environment. */
const cli = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const printedBefore = (yield* TestConsole.logLines).length;
    yield* Command.runWith(outboxCommand, { version: "0.0.0-test" })(args);
    return (yield* TestConsole.logLines).slice(printedBefore).join("\n");
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));

describe("outbox commands", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("list and retry a stopped server's failed effects", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-cli-outbox-" });
        const stateDir = path.join(homeDir, "userdata");
        // Rows that failed every attempt, as a server left them; the second starts a job that
        // never ran, which a retry cannot run either.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO outbox (
              entity, type, payload, status, attempt_count, available_at, last_error,
              created_at, updated_at, completed_at
            )
            VALUES (
              'job:j1', 'job.cancel', '{"type":"job.cancel","jobId":"j1"}', 'failed', 5, 0,
              'disk I/O error', 1700000000000, 1700000000000, 1700000000000
            ), (
              'job:j2', 'job.run', '{"type":"job.run","jobId":"j2","workspaceId":"w1","input":"go"}',
              'failed', 5, 0, 'disk I/O error', 1700000000000, 1700000000000, 1700000000000
            )
          `;
        }).pipe(
          Effect.provide(
            Sqlite.layer.pipe(
              Layer.provide(
                ServerConfig.layerTest({
                  homeDir,
                  stateDir,
                  databasePath: path.join(stateDir, "state.sqlite"),
                }),
              ),
            ),
          ),
        );
        const flags = ["--home-dir", homeDir];

        const listed = yield* cli(["list", ...flags]);
        assert.include(listed, "1 job.cancel (job:j1)");
        assert.include(listed, "last error: disk I/O error");
        assert.include(yield* cli(["retry", ...flags, "1"]), "Queued effect 1");
        assert.include(yield* cli(["retry", ...flags, "1"]), "No failed effect found for 1.");
        const refused = yield* cli(["retry", ...flags, "2"]).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "UserError");
        assert.include(refused.message, "Start a new job instead.");
        // A refusal prints its message and no stack: the CLI renders it and the runtime stays quiet.
        assert.include((yield* TestConsole.errorLines).join("\n"), "Start a new job instead.");
        assert.strictEqual(Runtime.getErrorReported(refused), false);
        assert.include(yield* cli(["list", ...flags]), "2 job.run (job:j2)");
        // The refused row is the way out: an admin discards it, and only a failed row.
        assert.include(yield* cli(["discard", ...flags, "1"]), "No failed effect found for 1.");
        assert.include(yield* cli(["discard", ...flags, "2"]), "Discarded effect 2.");
        assert.include(yield* cli(["discard", ...flags, "2"]), "No failed effect found for 2.");
        assert.include(yield* cli(["list", ...flags]), "No failed outbox effects.");
      }).pipe(Effect.scoped),
    );
  });
});
