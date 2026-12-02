import type { FailedOutboxEffect } from "@toolspell/contracts";
import { readRunningServer, type RunningServer } from "@toolspell/shared/runtimeState";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Argument, CliError, Command } from "effect/cli";
import type * as SqlError from "effect/sql/SqlError";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import * as EffectOutbox from "../core/EffectOutbox.ts";
import * as HomeLock from "../persistence/HomeLock.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layerAuthBesideServer } from "../server.ts";
import { homeDirFlag, iso, jsonFlag, layerCommandConfig } from "./config.ts";
import { NoHomeError, withServerClient, type ServerCall } from "./runningServer.ts";

/**
 * Runs `call` through the home's running server, whose worker picks a retried row up at once.
 * With none running, `direct` works on the storage under the home lock, and the next start runs
 * what it queued. Never creates a home.
 */
const withHomeOutbox = Effect.fn("cli.outbox.withHome")(
  function* <A>(
    _homeDir: Option.Option<string>,
    call: ServerCall<A>,
    direct: (outbox: EffectOutbox.EffectOutbox["Service"]) => Effect.Effect<A, SqlError.SqlError>,
  ) {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const running: Option.Option<RunningServer> = yield* readRunningServer(config.stateDir);
    if (Option.isSome(running)) {
      return yield* EnvironmentAuth.EnvironmentAuth.pipe(
        Effect.flatMap((auth) =>
          withServerClient(auth, running.value, "toolspell outbox list", call),
        ),
        Effect.provide(layerAuthBesideServer),
      );
    }
    if (!(yield* fs.exists(config.databasePath))) {
      return yield* new NoHomeError({ homeDir: config.homeDir });
    }
    return yield* EffectOutbox.EffectOutbox.pipe(
      Effect.flatMap(direct),
      Effect.provide(
        EffectOutbox.layer.pipe(Layer.provide(Sqlite.layer), Layer.provide(HomeLock.layer)),
      ),
    );
  },
  (effect, homeDir) => effect.pipe(Effect.provide(layerCommandConfig(homeDir))),
);

const formatFailed = (effects: ReadonlyArray<FailedOutboxEffect>, json: boolean) => {
  if (json) {
    return JSON.stringify(
      effects.map((effect) => ({
        ...effect,
        createdAt: iso(effect.createdAt),
        failedAt: iso(effect.failedAt),
      })),
      null,
      2,
    );
  }
  if (effects.length === 0) return "No failed outbox effects.";
  return effects
    .map((effect) =>
      [
        `${effect.id} ${effect.type} (${effect.entity})`,
        `  attempts: ${effect.attempts}`,
        `  failed: ${iso(effect.failedAt)}`,
        `  last error: ${effect.lastError ?? "none recorded"}`,
      ].join("\n"),
    )
    .join("\n\n");
};

const listCommand = Command.make("list", { homeDir: homeDirFlag, json: jsonFlag }, (flags) =>
  withHomeOutbox(
    flags.homeDir,
    (call) => call("outbox.listFailed", undefined),
    (outbox) => outbox.listFailed,
  ).pipe(Effect.flatMap((effects) => Console.log(formatFailed(effects, flags.json)))),
).pipe(Command.withDescription("List outbox effects that failed every attempt."));

const retryCommand = Command.make(
  "retry",
  {
    homeDir: homeDirFlag,
    id: Argument.Int("id").pipe(
      Argument.withDescription("Id of a failed effect, from `outbox list`."),
    ),
  },
  (flags) =>
    withHomeOutbox(
      flags.homeDir,
      // The refusal is an answer, not a failed call, so it passes the call's error mapping.
      (call) =>
        call("outbox.retry", { id: flags.id }).pipe(
          Effect.catchTags({ OutboxRetryRefusedError: (refused) => Effect.succeed(refused) }),
        ),
      (outbox) =>
        outbox
          .retryFailed(flags.id)
          .pipe(
            Effect.catchTags({ OutboxRetryRefusedError: (refused) => Effect.succeed(refused) }),
          ),
    ).pipe(
      Effect.flatMap((retried) =>
        typeof retried !== "boolean"
          ? Effect.fail(new CliError.UserError({ cause: retried }))
          : Console.log(
              retried
                ? `Queued effect ${flags.id} for another round of attempts.`
                : `No failed effect found for ${flags.id}.`,
            ),
      ),
    ),
).pipe(Command.withDescription("Give a failed outbox effect another round of attempts."));

const discardCommand = Command.make(
  "discard",
  {
    homeDir: homeDirFlag,
    id: Argument.Int("id").pipe(
      Argument.withDescription("Id of a failed effect, from `outbox list`."),
    ),
  },
  (flags) =>
    withHomeOutbox(
      flags.homeDir,
      (call) => call("outbox.discard", { id: flags.id }),
      (outbox) => outbox.discardFailed(flags.id),
    ).pipe(
      Effect.flatMap((discarded) =>
        Console.log(
          discarded ? `Discarded effect ${flags.id}.` : `No failed effect found for ${flags.id}.`,
        ),
      ),
    ),
).pipe(Command.withDescription("Delete a failed outbox effect for good, so it never runs again."));

export const outboxCommand = Command.make("outbox").pipe(
  Command.withDescription(
    "See, retry and discard the side effects (such as starting a job) that failed every attempt.",
  ),
  Command.withSubcommands([listCommand, retryCommand, discardCommand]),
);
