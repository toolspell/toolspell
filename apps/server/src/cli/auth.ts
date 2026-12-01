// Adapted from T3 Code (MIT): apps/server/src/cli/auth.ts.
import { AuthSessionId } from "@toolspell/contracts";
import { readRunningServer, type RunningServer } from "@toolspell/shared/runtimeState";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Argument, Command } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type { PairingGrantRecord } from "../auth/PairingGrantStore.ts";
import type { StoredSession } from "../auth/SessionStore.ts";
import { ServerConfig } from "../config.ts";
import * as HomeLock from "../persistence/HomeLock.ts";
import { layerAuth, layerAuthBesideServer } from "../server.ts";
import { homeDirFlag, iso, jsonFlag, layerCommandConfig } from "./config.ts";
import { NoHomeError, withServerClient } from "./runningServer.ts";

/**
 * Runs `use` on the home's auth storage: beside its running server, or, with none running, under
 * the home lock, so no server starts midway. Never creates a home.
 */
const withHomeAuth = Effect.fn("cli.auth.withHomeAuth")(
  function* <A, E, R>(
    _homeDir: Option.Option<string>,
    use: (
      auth: EnvironmentAuth.EnvironmentAuth["Service"],
      running: Option.Option<RunningServer>,
    ) => Effect.Effect<A, E, R>,
  ) {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const running = yield* readRunningServer(config.stateDir);
    if (Option.isNone(running) && !(yield* fs.exists(config.databasePath))) {
      return yield* new NoHomeError({ homeDir: config.homeDir });
    }
    const run = EnvironmentAuth.EnvironmentAuth.pipe(Effect.flatMap((auth) => use(auth, running)));
    return yield* Option.isSome(running)
      ? run.pipe(Effect.provide(layerAuthBesideServer))
      : run.pipe(Effect.provide(layerAuth.pipe(Layer.provide(HomeLock.layer))));
  },
  (effect, homeDir) => effect.pipe(Effect.provide(layerCommandConfig(homeDir))),
);

/** Revokes through the running server, which closes the session's open sockets. */
const revokeThroughServer = (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  server: RunningServer,
  sessionId: AuthSessionId,
) =>
  withServerClient(auth, server, "toolspell auth session list", (call) =>
    Effect.gen(function* () {
      const active = yield* call("auth.listSessions", undefined);
      if (!active.some((session) => session.id === sessionId)) return false;
      yield* call("auth.revokeSession", { sessionId });
      return true;
    }),
  );

const formatSessions = (sessions: ReadonlyArray<StoredSession>, json: boolean) => {
  if (json) {
    return JSON.stringify(
      sessions.map((session) => ({
        ...session,
        createdAt: iso(session.createdAt),
        expiresAt: iso(session.expiresAt),
        lastSeenAt: iso(session.lastSeenAt),
      })),
      null,
      2,
    );
  }
  if (sessions.length === 0) return "No active sessions.";
  return sessions
    .map((session) =>
      [
        `${session.id} (${session.label})`,
        `  scopes: ${session.scopes.join(" ")}`,
        `  method: ${session.method}`,
        `  subject: ${session.subject}`,
        `  created: ${iso(session.createdAt)}`,
        `  last seen: ${iso(session.lastSeenAt)}`,
        `  expires: ${iso(session.expiresAt)}`,
      ].join("\n"),
    )
    .join("\n\n");
};

const formatPairingGrants = (grants: ReadonlyArray<PairingGrantRecord>, json: boolean) => {
  if (json) {
    return JSON.stringify(
      grants.map((grant) => ({
        ...grant,
        createdAt: iso(grant.createdAt),
        expiresAt: iso(grant.expiresAt),
      })),
      null,
      2,
    );
  }
  if (grants.length === 0) return "No active pairing links.";
  return grants
    .map((grant) =>
      [
        grant.subject === EnvironmentAuth.AUTH_SUBJECTS.startup
          ? `${grant.id} (the link the server printed at startup)`
          : grant.id,
        `  scopes: ${grant.scopes.join(" ")}`,
        `  created: ${iso(grant.createdAt)}`,
        `  expires: ${iso(grant.expiresAt)}`,
      ].join("\n"),
    )
    .join("\n\n");
};

const sessionListCommand = Command.make("list", { homeDir: homeDirFlag, json: jsonFlag }, (flags) =>
  withHomeAuth(flags.homeDir, (auth) => auth.listSessions).pipe(
    Effect.flatMap((sessions) => Console.log(formatSessions(sessions, flags.json))),
  ),
).pipe(Command.withDescription("List active sessions without revealing their tokens."));

const sessionRevokeCommand = Command.make(
  "revoke",
  {
    homeDir: homeDirFlag,
    sessionId: Argument.String("session-id").pipe(
      Argument.withDescription("Session id to revoke, from `auth session list`."),
      Argument.withSchema(AuthSessionId),
    ),
  },
  (flags) =>
    withHomeAuth(flags.homeDir, (auth, running) =>
      Option.match(running, {
        onNone: () => auth.revokeSession(flags.sessionId),
        onSome: (server) => revokeThroughServer(auth, server, flags.sessionId),
      }),
    ).pipe(
      Effect.flatMap((revoked) =>
        Console.log(
          revoked
            ? `Revoked session ${flags.sessionId}. Its open connections are closed.`
            : `No active session found for ${flags.sessionId}.`,
        ),
      ),
    ),
).pipe(Command.withDescription("Revoke an active session and close its open connections."));

const pairingListCommand = Command.make("list", { homeDir: homeDirFlag, json: jsonFlag }, (flags) =>
  withHomeAuth(flags.homeDir, (auth) => auth.listPairingGrants).pipe(
    Effect.flatMap((grants) => Console.log(formatPairingGrants(grants, flags.json))),
  ),
).pipe(Command.withDescription("List unused pairing links without revealing their tokens."));

const pairingRevokeCommand = Command.make(
  "revoke",
  {
    homeDir: homeDirFlag,
    id: Argument.String("id").pipe(
      Argument.withDescription("Pairing link id to revoke, from `auth pairing list`."),
    ),
  },
  (flags) =>
    // A grant is checked in the database when spent, so a running server needs no notice.
    withHomeAuth(flags.homeDir, (auth) => auth.revokePairingGrant(flags.id)).pipe(
      Effect.flatMap((revoked) =>
        Console.log(
          revoked
            ? `Revoked pairing link ${flags.id}.`
            : `No unused pairing link found for ${flags.id}.`,
        ),
      ),
    ),
).pipe(Command.withDescription("Revoke an unused pairing link."));

export const authCommand = Command.make("auth").pipe(
  Command.withDescription(
    "Manage the sessions and pairing links of a home, from the server's machine.",
  ),
  Command.withSubcommands([
    Command.make("session").pipe(
      Command.withDescription("List and revoke sessions."),
      Command.withSubcommands([sessionListCommand, sessionRevokeCommand]),
    ),
    Command.make("pairing").pipe(
      Command.withDescription("List and revoke unused pairing links."),
      Command.withSubcommands([pairingListCommand, pairingRevokeCommand]),
    ),
  ]),
);
