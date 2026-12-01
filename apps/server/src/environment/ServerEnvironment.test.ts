// Adapted from T3 Code (MIT): apps/server/src/environment/ServerEnvironment.test.ts.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { HttpServerRequest } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as FakeRunner from "../runners/FakeRunner.ts";
import { layerServicesTest } from "../testkit.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";

describe("environment id", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect.each([
      { name: "missing", content: undefined },
      { name: "empty", content: "" },
      { name: "whitespace-only", content: " \t\n" },
    ])("two racing starts agree on one id when the file is $name", ({ content }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-environment-" });
        const stateDir = path.join(homeDir, "userdata");
        const file = path.join(stateDir, "environment-id");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        if (content !== undefined) yield* fs.writeFileString(file, content);

        // Both starts generate an id before either publishes one. When the file stays empty,
        // both read it empty before either recovers, and the second recovers only after the
        // first finished, so it must publish the first one's id instead of its own.
        const bothGenerated = yield* Deferred.make<void>();
        const bothReadEmpty = yield* Deferred.make<void>();
        const firstStarted = yield* Deferred.make<void>();
        let toGenerate = 2;
        let emptyReads = 0;
        const start = Effect.gen(function* () {
          const environment = yield* ServerEnvironment.ServerEnvironment;
          return environment.environmentId;
        }).pipe(
          Effect.tap(() => Deferred.succeed(firstStarted, undefined)),
          Effect.provide(
            Layer.fresh(ServerEnvironment.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  EnvironmentAuthPolicy.layer,
                  // Never called: these starts only read the id.
                  Layer.succeed(
                    EnvironmentAuth.EnvironmentAuth,
                    {} as EnvironmentAuth.EnvironmentAuth["Service"],
                  ),
                ).pipe(
                  Layer.provideMerge(
                    ServerConfig.layerTest({
                      homeDir,
                      stateDir,
                      databasePath: path.join(stateDir, "state.sqlite"),
                    }),
                  ),
                ),
              ),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (target) =>
              fs.readFileString(target).pipe(
                Effect.tap((value) =>
                  Effect.gen(function* () {
                    if (target !== file || toGenerate > 0 || value.trim() !== "") return;
                    if (++emptyReads === 2) {
                      yield* Deferred.succeed(bothReadEmpty, undefined);
                      yield* Deferred.await(firstStarted);
                    } else {
                      yield* Deferred.await(bothReadEmpty);
                    }
                  }),
                ),
              ),
          }),
          Effect.provideService(SecureRandom.SecureRandom, {
            ...random,
            uuidV4: () =>
              random.uuidV4().pipe(
                Effect.tap(() =>
                  --toGenerate === 0 ? Deferred.succeed(bothGenerated, undefined) : Effect.void,
                ),
                Effect.tap(() => Deferred.await(bothGenerated)),
              ),
          }),
        );

        const [first, second] = yield* Effect.all([start, start], { concurrency: "unbounded" });
        assert.strictEqual(first, second);
        assert.strictEqual((yield* fs.readFileString(file)).trim(), first);
      }),
    );
  });
});

describe("environment descriptor", () => {
  it.effect.each([
    { name: "a loopback server, to a visitor", host: "127.0.0.1", session: false, label: false },
    { name: "a loopback server, to a session", host: "127.0.0.1", session: true, label: true },
    // Remote clients tell environments apart by it before they pair.
    { name: "a server other devices reach", host: "0.0.0.0", session: false, label: true },
  ])("names the host of $name: $label", ({ host, session, label }) =>
    Effect.gen(function* () {
      const environment = yield* ServerEnvironment.ServerEnvironment;
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        subject: "one-time-token",
        method: "bearer-access-token",
        scopes: ["read"],
        label: "test",
      });
      const request = HttpServerRequest.fromWeb(
        new Request("http://localhost/.well-known/toolspell/environment", {
          headers: session ? { authorization: `Bearer ${Redacted.value(issued.token)}` } : {},
        }),
      );
      const descriptor = yield* environment.getDescriptor(request);
      assert.strictEqual("label" in descriptor, label);
      assert.strictEqual(descriptor.environmentId, environment.environmentId);
      assert.strictEqual(descriptor.serverVersion, "0.0.0-test");
    }).pipe(Effect.provide(layerServicesTest(FakeRunner.layer(), { host }))),
  );
});
