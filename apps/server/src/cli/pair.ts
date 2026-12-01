import { ALL_AUTH_SCOPES, STANDARD_AUTH_SCOPES } from "@toolspell/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CliError, Command, Flag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as RuntimeState from "../persistence/RuntimeState.ts";
import * as Server from "../server.ts";
import { homeDirFlag, layerCommandConfig } from "./config.ts";

export const pairCommand = Command.make(
  "pair",
  {
    homeDir: homeDirFlag,
    admin: Flag.Boolean("admin").pipe(
      Flag.withDescription("Also allow managing access (pairing devices, revoking sessions)."),
      Flag.withDefault(false),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      // Before storage opens, so pair never creates or migrates a home no server uses.
      const server = yield* RuntimeState.findRunning().pipe(
        Effect.provide(layerCommandConfig(flags.homeDir)),
      );
      // Under the running server's auth policy, which refuses a link it takes none of.
      const grant = yield* Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
        auth.createPairingGrant({
          scopes: flags.admin ? ALL_AUTH_SCOPES : STANDARD_AUTH_SCOPES,
          subject: EnvironmentAuth.AUTH_SUBJECTS.pairingLink,
        }),
      ).pipe(
        Effect.provide(
          Server.layerAuthBesideServer.pipe(
            Layer.provide(layerCommandConfig(flags.homeDir, server)),
          ),
        ),
        Effect.catchTags({
          PairingLinksDisabledError: (refused) =>
            Effect.fail(new CliError.UserError({ cause: refused })),
        }),
      );
      yield* Console.log(`pairingUrl: ${server.webOrigin}/pair#token=${grant.token}`);
    }),
).pipe(
  Command.withDescription(
    "Print a one-time link that pairs another browser or device with the running server.",
  ),
);
