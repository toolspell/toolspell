// Adapted from T3 Code (MIT): apps/server/src/cli/doctor.ts.
import { readRunningServer } from "@toolspell/shared/runtimeState";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command, Flag, Prompt } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { ServerConfig } from "../config.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as HomeLock from "../persistence/HomeLock.ts";
import { formatBytes, homeDirFlag, layerCommandConfig } from "./config.ts";

const runDoctor = Effect.fn("cli.doctor")(function* (options: {
  readonly fix: boolean;
  readonly dryRun: boolean;
  readonly interactive: boolean;
}) {
  const config = yield* ServerConfig;
  const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
  const running = yield* readRunningServer(config.stateDir);
  yield* Console.log(`Home: ${config.homeDir}`);
  yield* Console.log(
    Option.match(running, {
      onNone: () => "Server: not running.",
      onSome: (server) =>
        `Server: ${server.serverVersion ?? "version unknown"}, PID ${server.pid}, at ${server.origin}.`,
    }),
  );
  if (
    Option.exists(
      running,
      (server) =>
        server.serverVersion !== undefined && server.serverVersion !== packageJson.version,
    )
  ) {
    yield* Console.log(`  This CLI is ${packageJson.version}, another version than the server.`);
  }
  const status = yield* maintenance.inspect(config.databasePath);
  yield* Console.log(
    `Database: ${formatBytes(status.databaseBytes)}, ${formatBytes(status.reclaimableBytes)} reclaimable.`,
  );
  if (status.pendingMigrations) {
    yield* Console.log(
      "  An older Toolspell last opened it; the next server start of this version migrates it.",
    );
  }
  if (status.failedOutboxEffects > 0) {
    yield* Console.log(
      `Side effects that failed every attempt: ${status.failedOutboxEffects}. See them with \`toolspell outbox list\`.`,
    );
  }

  const recommended =
    !status.incrementalVacuumEnabled ||
    status.reclaimableBytes >= DatabaseMaintenance.COMPACTION_RECOMMENDED_BYTES;
  if (status.incrementalVacuumEnabled && status.reclaimableBytes === 0) {
    return yield* Console.log("Nothing to repair.");
  }
  yield* Console.log(
    [
      "",
      `Reclaim database space${recommended ? " (recommended)" : ""}`,
      `  ${
        status.incrementalVacuumEnabled
          ? "Returns unused space to disk."
          : "Returns unused space to disk and turns on automatic shrinking."
      }`,
      `  Rewrites the whole ${formatBytes(status.databaseBytes)} database while no server runs, and may need that much free disk space.`,
    ].join("\n"),
  );
  if (options.dryRun) return yield* Console.log("\nDry run: nothing changed.");
  if (!options.fix && !options.interactive) {
    return yield* Console.log(
      "\nRun in a terminal to choose, or pass --fix for the recommended repairs.",
    );
  }
  const chosen = options.fix
    ? recommended
    : yield* Prompt.run(
        Prompt.Confirm({ message: "Reclaim database space now?", initial: recommended }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
  if (!chosen) return yield* Console.log("Nothing changed.");
  // Holding the lock refuses a server started mid-repair; a running one refuses the repair.
  const result = yield* Effect.scoped(
    Effect.andThen(HomeLock.hold(), maintenance.compact(config.databasePath)),
  );
  yield* Console.log(
    `\nDone: ${formatBytes(result.beforeBytes)} -> ${formatBytes(result.afterBytes)}.`,
  );
});

export const doctorCommand = Command.make(
  "doctor",
  {
    homeDir: homeDirFlag,
    fix: Flag.Boolean("fix").pipe(
      Flag.withDescription("Apply the recommended repairs without asking."),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Show the repairs without changing anything, even with --fix."),
      Flag.withDefault(false),
    ),
  },
  (flags) =>
    runDoctor({
      fix: flags.fix,
      dryRun: flags.dryRun,
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    }).pipe(
      Effect.provide(Layer.merge(DatabaseMaintenance.layer, layerCommandConfig(flags.homeDir))),
    ),
).pipe(
  Command.withDescription(
    "Inspect a Toolspell home: its server, database, and failed side effects. Repairs need the server stopped.",
  ),
);
