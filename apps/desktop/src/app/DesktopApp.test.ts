import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Net from "@toolspell/shared/Net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronSession from "../electron/ElectronSession.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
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
  readonly whenReady: Effect.Effect<void, ElectronApp.ElectronAppWhenReadyError>;
  readonly listeners?: Map<string, Listener>;
  readonly quitCalled?: Deferred.Deferred<void>;
}

/** A desktop whose Electron never becomes ready, recording what the app does about it. */
const layerDesktop = ({
  calls,
  logs,
  background,
  whenReady,
  listeners,
  quitCalled,
}: DesktopDouble) =>
  DesktopLifecycle.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layerTest({ background }),
        DesktopState.layer,
        DesktopShutdown.layer,
        Layer.succeed(DesktopAppIdentity.DesktopAppIdentity, {
          logDir: "/logs",
          configureDock: Effect.void,
        }),
        Layer.succeed(DesktopBackendManager.DesktopBackendManager, {
          start: () => Effect.void,
          stop: Effect.sync(() => calls.push("stop server")),
        }),
        Layer.succeed(DesktopObservability.DesktopBackendOutputLog, {
          path: "/logs/server.log",
          write: () => Effect.void,
          tail: Effect.succeed(""),
        }),
        Layer.succeed(DesktopApplicationMenu.DesktopApplicationMenu, { configure: Effect.void }),
        Layer.succeed(DesktopWindow.DesktopWindow, unused(DesktopWindow.DesktopWindow)),
        DesktopAppSettings.layerTest(),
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
        Layer.succeed(ElectronSession.ElectronSession, unused(ElectronSession.ElectronSession)),
        Layer.succeed(ElectronTheme.ElectronTheme, {
          ...unused(ElectronTheme.ElectronTheme),
          onUpdated: () => Effect.void,
        }),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          ...unused(ElectronWindow.ElectronWindow),
          destroyAll: Effect.sync(() => calls.push("destroy windows")),
        }),
        Layer.succeed(Net.NetService, unused(Net.NetService)),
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
