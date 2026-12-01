import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ALL_AUTH_SCOPES,
  STANDARD_AUTH_SCOPES,
  WS_PATH,
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
} from "@toolspell/contracts";
import { runtimeStatePath } from "@toolspell/shared/runtimeState";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as TestConsole from "effect/testing/TestConsole";
import { HttpServer } from "effect/http";
import { Command } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as HomeLock from "../persistence/HomeLock.ts";
import * as FakeRunner from "../runners/FakeRunner.ts";
import { layerAuth, layerHttpServer, layerServices } from "../server.ts";
import { authCommand } from "./auth.ts";

/** Runs `toolspell auth <args>` and returns what it printed. Reads no environment. */
const cli = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const printedBefore = (yield* TestConsole.logLines).length;
    yield* Command.runWith(authCommand, { version: "0.0.0-test" })(args);
    return (yield* TestConsole.logLines).slice(printedBefore).join("\n");
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));

const makeHome = Effect.fn("test.makeHome")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-cli-auth-" });
  const stateDir = path.join(homeDir, "userdata");
  const config = {
    homeDir,
    stateDir,
    databasePath: path.join(stateDir, "state.sqlite"),
    secretsDir: path.join(stateDir, "secrets"),
  };
  return {
    homeDir,
    config,
    /** Works on the home's storage as a server would, while no server runs. */
    seed: <A, E>(effect: Effect.Effect<A, E, EnvironmentAuth.EnvironmentAuth>) =>
      effect.pipe(Effect.provide(layerAuth.pipe(Layer.provide(ServerConfig.layerTest(config))))),
  };
});

const pairBrowser = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const grant = yield* auth.createPairingGrant({
    scopes: STANDARD_AUTH_SCOPES,
    subject: EnvironmentAuth.AUTH_SUBJECTS.pairingLink,
  });
  return yield* auth.pair(grant.token, "Phone", undefined);
});

describe("auth commands", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("never create a home no server has used", () =>
      Effect.gen(function* () {
        const { homeDir } = yield* makeHome();
        const error = yield* Effect.flip(cli(["session", "list", "--home-dir", homeDir]));
        assert.include(error.message, "No Toolspell server has used");
        assert.deepStrictEqual(yield* (yield* FileSystem.FileSystem).readDirectory(homeDir), []);
      }).pipe(Effect.scoped),
    );

    it.effect("list and revoke sessions and pairing links of a stopped server's home", () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        const { session } = yield* home.seed(pairBrowser);
        // The admin link a server printed at startup is listed too, so a leaked one can be revoked.
        const link = yield* home.seed(
          Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
            Effect.andThen(
              auth.createPairingGrant({
                scopes: ALL_AUTH_SCOPES,
                subject: EnvironmentAuth.AUTH_SUBJECTS.startup,
              }),
              auth.listPairingGrants,
            ),
          ),
        );
        const flags = ["--home-dir", home.homeDir];

        assert.include(yield* cli(["session", "list", ...flags]), `${session.id} (Phone)`);
        assert.include(
          yield* cli(["pairing", "list", ...flags]),
          `${link[0]!.id} (the link the server printed at startup)`,
        );

        assert.include(
          yield* cli(["session", "revoke", ...flags, session.id]),
          `Revoked session ${session.id}.`,
        );
        assert.include(
          yield* cli(["session", "revoke", ...flags, session.id]),
          "No active session found",
        );
        assert.include(
          yield* cli(["pairing", "revoke", ...flags, link[0]!.id]),
          `Revoked pairing link ${link[0]!.id}.`,
        );
        assert.strictEqual(yield* cli(["session", "list", ...flags]), "No active sessions.");
        assert.strictEqual(yield* cli(["pairing", "list", ...flags]), "No active pairing links.");
      }).pipe(Effect.scoped),
    );

    it.effect("never create a signing key beside a running server, which keeps its own", () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* home.seed(pairBrowser);
        const key = path.join(home.config.secretsDir, "server-signing-key.bin");
        yield* fs.remove(key);
        // A server holds the home and signs with the key it read when it started.
        yield* Layer.build(HomeLock.layer.pipe(Layer.provide(ServerConfig.layerTest(home.config))));
        yield* fs.writeFileString(
          runtimeStatePath(home.config.stateDir),
          JSON.stringify({
            version: 1,
            pid: process.pid,
            origin: "http://127.0.0.1:1",
            webOrigin: "http://127.0.0.1:1",
            mode: "web",
            host: "127.0.0.1",
            startedAt: "2026-12-01T00:00:00.000Z",
          }),
        );
        const error = yield* Effect.flip(cli(["session", "list", "--home-dir", home.homeDir]));
        assert.include(error.message, "is missing, but the running server still uses the one");
        assert.isFalse(yield* fs.exists(key));
      }).pipe(Effect.scoped),
    );

    it.effect("revoke through a running server, which closes the session's open socket", () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        const fs = yield* FileSystem.FileSystem;
        // A server on the home, holding its lock and announcing itself as a real one does.
        const server = yield* Layer.build(
          layerHttpServer.pipe(
            Layer.provideMerge(layerServices(FakeRunner.layer())),
            Layer.provide(HomeLock.layer),
            Layer.provideMerge(
              ServerConfig.layer({
                version: "0.0.0-test",
                mode: "web",
                homeDir: home.homeDir,
                host: "127.0.0.1",
                port: 0,
                webOrigin: Option.none(),
                staticDir: Option.none(),
                devAllowedOrigins: [],
                bootstrapToken: Option.none(),
                bootstrapSecret: Option.none(),
              }),
            ),
          ),
        );
        const { sessionCookieName } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(server));
        const origin = yield* HttpServer.addressFormattedWith(Effect.succeed).pipe(
          Effect.provide(server),
        );
        yield* fs.writeFileString(
          runtimeStatePath(home.config.stateDir),
          JSON.stringify({
            version: 1,
            pid: process.pid,
            origin,
            webOrigin: origin,
            mode: "web",
            host: "127.0.0.1",
            startedAt: "2026-12-01T00:00:00.000Z",
          }),
        );
        const { session, token } = yield* pairBrowser.pipe(Effect.provide(server));
        const socket = new globalThis.WebSocket(
          `${origin.replace(/^http/, "ws")}${WS_PATH}?${PROTOCOL_QUERY_PARAM}=${PROTOCOL_VERSION}`,
          { headers: { cookie: `${sessionCookieName}=${Redacted.value(token)}` } },
        );
        const opened = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<void>();
        socket.addEventListener("open", () => opened.resolve());
        socket.addEventListener("close", () => closed.resolve());
        yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
        yield* Effect.promise(() => opened.promise);

        assert.include(
          yield* cli(["session", "revoke", "--home-dir", home.homeDir, session.id]),
          `Revoked session ${session.id}.`,
        );
        yield* Effect.promise(() => closed.promise);
        // The CLI's own session ends with the command.
        const auth = yield* EnvironmentAuth.EnvironmentAuth.pipe(Effect.provide(server));
        assert.deepStrictEqual(yield* auth.listSessions, []);
      }).pipe(Effect.scoped),
    );
  });
});
