// @effect-diagnostics nodeBuiltinImport:off - a real SQLite lock stands in for another server, and a plain emitter for the process's signals.
import * as NodeEvents from "node:events";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Net from "@toolspell/shared/Net";
import { homeLockPath, homeStateDir } from "@toolspell/shared/runtimeState";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSession from "../electron/ElectronSession.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopApp from "./DesktopApp.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopUncaughtErrors from "./DesktopUncaughtErrors.ts";

const unused = <S>(_tag: { readonly Service: S }) => ({}) as S;

type Listener = (...args: Array<any>) => void;

interface DesktopDouble {
  readonly calls: Array<string>;
  readonly logs?: Array<string>;
  readonly background: boolean;
  readonly environment?: Partial<DesktopEnvironment.DesktopEnvironment["Service"]>;
  readonly whenReady: Effect.Effect<void, ElectronApp.ElectronAppWhenReadyError>;
  readonly listeners?: Map<string, Listener>;
  readonly quitCalled?: Deferred.Deferred<void>;
}

/** A desktop whose Electron never becomes ready, recording what the app does about it. */
const layerDesktop = ({
  calls,
  logs,
  background,
  environment,
  whenReady,
  listeners,
  quitCalled,
}: DesktopDouble) =>
  DesktopLifecycle.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layerTest({ background, ...environment }),
        DesktopState.layer,
        DesktopShutdown.layer,
        Layer.succeed(DesktopAppIdentity.DesktopAppIdentity, {
          logDir: "/logs",
          configureDock: Effect.void,
        }),
        Layer.succeed(DesktopBackendManager.DesktopBackendManager, {
          start: ({ port }) => Effect.sync(() => calls.push(`start server on ${port}`)),
          stop: Effect.sync(() => calls.push("stop server")),
          currentBootstrapToken: Effect.die("unused"),
        }),
        Layer.succeed(DesktopObservability.DesktopBackendOutputLog, {
          path: "/logs/server.log",
          write: () => Effect.void,
          tail: Effect.succeed(""),
        }),
        Layer.succeed(DesktopApplicationMenu.DesktopApplicationMenu, { configure: Effect.void }),
        Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
          getBearerToken: () => Effect.never,
        }),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          ...unused(DesktopWindow.DesktopWindow),
          ensureMain: Effect.sync(() => calls.push("open window")),
          flushMainWindowBounds: Effect.void,
        }),
        DesktopAppSettings.layerTest(),
        DesktopIpc.layerTest({ invoke: new Map(), sync: new Map() }),
        Layer.succeed(DesktopUncaughtErrors.DesktopUncaughtErrors, { reportToLog: Effect.void }),
        Layer.succeed(ElectronApp.ElectronApp, {
          ...unused(ElectronApp.ElectronApp),
          on: (eventName, listener) =>
            Effect.sync(() => listeners?.set(eventName, listener as Listener)),
          whenReady,
          quit: Effect.sync(() => calls.push("quit")).pipe(
            Effect.andThen(
              quitCalled === undefined ? Effect.void : Deferred.succeed(quitCalled, undefined),
            ),
          ),
        }),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          ...unused(ElectronDialog.ElectronDialog),
          showErrorBox: (title, content) =>
            Effect.sync(() => calls.push(`error box ${title}: ${content}`)),
        }),
        Layer.succeed(ElectronProtocol.ElectronProtocol, {
          registerDesktopProtocol: ({ scheme, environmentOrigins }) =>
            Effect.sync(() => calls.push(`serve ${scheme} for ${environmentOrigins.join(" ")}`)),
        }),
        Layer.succeed(ElectronSession.ElectronSession, {
          ...unused(ElectronSession.ElectronSession),
          denyAllPermissions: Effect.void,
          cancelRequestsWhile: (urls) => Effect.sync(() => calls.push(`guard ${urls.join(" ")}`)),
        }),
        Layer.succeed(ElectronTheme.ElectronTheme, {
          ...unused(ElectronTheme.ElectronTheme),
          onUpdated: () => Effect.void,
          setSource: () => Effect.void,
        }),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          ...unused(ElectronWindow.ElectronWindow),
          destroyAll: Effect.sync(() => calls.push("destroy windows")),
        }),
        Layer.succeed(ElectronShell.ElectronShell, unused(ElectronShell.ElectronShell)),
        Layer.succeed(Net.NetService, unused(Net.NetService)),
        Layer.succeed(HttpClient.HttpClient, unused(HttpClient.HttpClient)),
        Layer.succeed(Mac.Mac, unused(Mac.Mac)),
        Layer.succeed(HostProcess.Events, new NodeEvents.EventEmitter()),
        SecureRandom.layerWebCrypto,
        Logger.layer(
          [
            Logger.make(({ message, cause, fiber }) => {
              const { component: _, ...annotations } = fiber.getRef(
                References.CurrentLogAnnotations,
              );
              const keys = Object.keys(annotations).filter(
                (key) => key !== "scope" && key !== "runId",
              );
              logs?.push(
                `${Array.isArray(message) ? message[0] : message} ${JSON.stringify(keys)}${cause.reasons.length > 0 ? " with cause" : ""}`,
              );
            }),
          ],
          { mergeWithExisting: false },
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );

const notReady = Effect.fail(
  new ElectronApp.ElectronAppWhenReadyError({ isPackaged: false, cause: "no display" }),
);

describe("DesktopApp fatal startup", () => {
  it.effect("shows the error box with the log path in the foreground, then quits", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const logFile = yield* Effect.gen(function* () {
        return (yield* Path.Path).join("/logs", "desktop.log");
      }).pipe(Effect.provide(NodeServices.layer));
      const exit = yield* Effect.exit(
        DesktopApp.program.pipe(
          Effect.provide(layerDesktop({ calls, background: false, whenReady: notReady })),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(calls, [
        `error box Toolspell could not start: Failed to wait for the Electron app to become ready (packaged: false).\n\nThe full log is in ${logFile}.`,
        "quit",
        "stop server",
      ]);
    }),
  );

  it.effect("only logs in the background, then quits", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const logs: Array<string> = [];
      const exit = yield* Effect.exit(
        DesktopApp.program.pipe(
          Effect.provide(layerDesktop({ calls, logs, background: true, whenReady: notReady })),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(calls, ["quit", "stop server"]);
      // The error stays in the cause; annotations carry no free text.
      assert.deepStrictEqual(logs, [
        'fatal startup error ["stage"] with cause',
        "Toolspell could not start []",
      ]);
    }),
  );
});

describe("DesktopApp quit", () => {
  it.effect("a quit before Electron is ready ends startup, stops the server, then quits", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const listeners = new Map<string, Listener>();
      const quitCalled = yield* Deferred.make<void>();
      const waitingForElectron = yield* Deferred.make<void>();
      const layer = layerDesktop({
        calls,
        background: false,
        whenReady: Deferred.succeed(waitingForElectron, undefined).pipe(
          Effect.andThen(Effect.never),
        ),
        listeners,
        quitCalled,
      });
      const program = yield* DesktopApp.program.pipe(Effect.provide(layer), Effect.forkChild);
      yield* Deferred.await(waitingForElectron);
      listeners.get("before-quit")?.({ preventDefault: () => undefined });
      assert.isTrue(Exit.isSuccess(yield* Fiber.await(program)));
      yield* Deferred.await(quitCalled);
      assert.deepStrictEqual(calls, ["destroy windows", "stop server", "quit"]);
    }),
  );
});

/** Runs the app with Electron ready until it quits, then ends it. */
const runUntilQuit = (double: Omit<DesktopDouble, "whenReady" | "quitCalled" | "background">) =>
  Effect.gen(function* () {
    const quitCalled = yield* Deferred.make<void>();
    const program = yield* DesktopApp.program.pipe(
      Effect.provide(
        layerDesktop({ ...double, background: false, whenReady: Effect.void, quitCalled }),
      ),
      Effect.forkChild,
    );
    return { quitCalled, program };
  });

describe("DesktopApp first server", () => {
  /** A home whose lock a test can take, as another server does. */
  const makeHome = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-app-home-" });
    yield* fs.makeDirectory(homeStateDir(home), { recursive: true });
    const lock = () => {
      const db = new NodeSqlite.DatabaseSync(homeLockPath(homeStateDir(home)));
      db.exec("BEGIN EXCLUSIVE");
      return { [Symbol.dispose]: () => db.close() };
    };
    return { home, lock };
  }).pipe(Effect.provide(NodeServices.layer));

  it.effect("waits for a stopping server to release the home, then starts its own", () =>
    Effect.gen(function* () {
      const { home, lock } = yield* makeHome;
      const calls: Array<string> = [];
      const held = lock();
      const { program } = yield* runUntilQuit({
        calls,
        environment: { serverHome: home, configuredPort: Option.some(4000) },
      });
      // The window opens at once, its origin serving before it with the port its policy names;
      // only the server waits for the home.
      const window = [
        "serve toolspell-dev for http://127.0.0.1:4000",
        "guard http://127.0.0.1:4000/* ws://127.0.0.1:4000/*",
        "open window",
      ];
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(calls, window);
      held[Symbol.dispose]();
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(calls, [...window, "start server on 4000"]);
      yield* Fiber.interrupt(program);
    }),
  );

  it.effect("reports a home another server keeps, and starts none", () =>
    Effect.gen(function* () {
      const { home, lock } = yield* makeHome;
      const calls: Array<string> = [];
      using _held = lock();
      const { quitCalled, program } = yield* runUntilQuit({
        calls,
        environment: { serverHome: home, configuredPort: Option.some(4000) },
      });
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(quitCalled);
      assert.deepStrictEqual(calls, [
        "serve toolspell-dev for http://127.0.0.1:4000",
        "guard http://127.0.0.1:4000/* ws://127.0.0.1:4000/*",
        "open window",
        `error box This Toolspell data is in use: Another Toolspell server is using ${home}. Quit it, or the Toolspell app that started it, then open Toolspell again.`,
        "quit",
      ]);
      yield* Fiber.interrupt(program);
    }),
  );

  it.effect("needs the dev runner's port in development", () =>
    Effect.gen(function* () {
      const { home } = yield* makeHome;
      const calls: Array<string> = [];
      const { quitCalled, program } = yield* runUntilQuit({
        calls,
        environment: { serverHome: home, isDevelopment: true, configuredPort: Option.none() },
      });
      yield* Deferred.await(quitCalled);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(program)));
      assert.deepStrictEqual(calls.slice(0, 2), [
        "error box Toolspell could not start: TOOLSPELL_PORT is missing; start the app with vp run dev:desktop.\n\nThe full log is in /logs/desktop.log.",
        "quit",
      ]);
    }),
  );
});
