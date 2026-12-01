// Adapted from T3 Code (MIT): apps/desktop/src/backend/DesktopHomeOwner.test.ts.
// @effect-diagnostics nodeBuiltinImport:off - a real SQLite lock stands in for another server.
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { homeLockPath, homeStateDir, runtimeStatePath } from "@toolspell/shared/runtimeState";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

/** Runs `body` with a fresh home whose lock it can take, as a server does. */
const withHome = <A, E>(
  body: (
    lock: () => Disposable,
  ) => Effect.Effect<A, E, DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-home-owner-" });
    yield* fs.makeDirectory(homeStateDir(home), { recursive: true });
    const lock = () => {
      const db = new NodeSqlite.DatabaseSync(homeLockPath(homeStateDir(home)));
      db.exec("BEGIN EXCLUSIVE");
      return { [Symbol.dispose]: () => db.close() };
    };
    return yield* body(lock).pipe(
      Effect.provide(DesktopEnvironment.layerTest({ serverHome: home })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("DesktopHomeOwner.awaitHomeRelease", () => {
  it.effect("goes ahead at once when no server holds the home", () =>
    withHome(() =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeRelease());
      }),
    ),
  );

  it.effect("waits for a stopping server to release the home", () =>
    withHome((lock) =>
      Effect.gen(function* () {
        const held = lock();
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeRelease());
        yield* TestClock.adjust("5 seconds");
        held[Symbol.dispose]();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));
      }),
    ),
  );

  it.effect("gives up on a home that stays held", () =>
    withHome((lock) =>
      Effect.gen(function* () {
        using _held = lock();
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeRelease());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(released));
        assert.isTrue(Option.isNone(yield* DesktopHomeOwner.readHomeOwner()));
        const { serverHome } = yield* DesktopEnvironment.DesktopEnvironment;
        yield* (yield* FileSystem.FileSystem).writeFileString(
          runtimeStatePath(homeStateDir(serverHome)),
          JSON.stringify({
            version: 1,
            pid: process.pid,
            origin: "http://127.0.0.1:3884",
            webOrigin: "http://127.0.0.1:3884",
            mode: "web",
            host: "127.0.0.1",
            startedAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        const owner = yield* DesktopHomeOwner.readHomeOwner();
        assert.deepStrictEqual(
          Option.map(owner, ({ pid }) => pid),
          Option.some(process.pid),
        );
      }),
    ),
  );
});

describe("DesktopHomeOwner.homeInUseMessage", () => {
  it("names the owner's PID and port when it is known", () => {
    const owner = {
      version: 1 as const,
      pid: 4242,
      origin: "http://127.0.0.1:3884",
      webOrigin: "http://127.0.0.1:3884",
      mode: "web" as const,
      host: "127.0.0.1",
      startedAt: "2026-01-01T00:00:00.000Z",
    };
    assert.include(
      DesktopHomeOwner.homeInUseMessage("/data", Option.some(owner)),
      "is using /data (PID 4242, port 3884)",
    );
    assert.include(
      DesktopHomeOwner.homeInUseMessage(
        "/data",
        Option.some({ ...owner, origin: "http://127.0.0.1" }),
      ),
      "(PID 4242, port 80)",
    );
    assert.include(
      DesktopHomeOwner.homeInUseMessage("/data", Option.some({ ...owner, serverVersion: "1.2.3" })),
      "Another Toolspell server (version 1.2.3) is using /data (PID 4242, port 3884)",
    );
    assert.include(
      DesktopHomeOwner.homeInUseMessage("/data", Option.none()),
      "Another Toolspell server is using /data.",
    );
  });
});
