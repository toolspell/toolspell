import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";

const unused = <S>(_tag: { readonly Service: S }) => ({}) as S;

type Listener = (...args: Array<any>) => void;

/** Records what the lifecycle asks of the app, and lets a test finish the shutdown it waits on. */
const makeHarness = Effect.fn(function* (platform: NodeJS.Platform) {
  const listeners = new Map<string, Listener>();
  const calls: Array<string> = [];
  const shutdownRequested = yield* Deferred.make<void>();
  const shutdownComplete = yield* Deferred.make<void>();
  const quitCalled = yield* Deferred.make<void>();
  const record = (call: string) => Effect.sync(() => calls.push(call));

  const layer = DesktopLifecycle.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layerTest({ platform }),
        DesktopState.layer,
        Layer.succeed(DesktopShutdown.DesktopShutdown, {
          request: record("request shutdown").pipe(
            Effect.andThen(Deferred.succeed(shutdownRequested, undefined)),
          ),
          awaitRequest: Deferred.await(shutdownRequested),
          awaitComplete: Deferred.await(shutdownComplete),
        }),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          ...unused(DesktopWindow.DesktopWindow),
          activate: record("activate window"),
          syncAppearance: Effect.void,
        }),
        Layer.succeed(ElectronApp.ElectronApp, {
          ...unused(ElectronApp.ElectronApp),
          on: (eventName, listener) =>
            Effect.acquireRelease(
              Effect.sync(() => listeners.set(eventName, listener as Listener)),
              () => Effect.sync(() => listeners.delete(eventName)),
            ),
          quit: record("quit").pipe(Effect.andThen(Deferred.succeed(quitCalled, undefined))),
        }),
        Layer.succeed(ElectronTheme.ElectronTheme, {
          ...unused(ElectronTheme.ElectronTheme),
          onUpdated: () => Effect.void,
        }),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          ...unused(ElectronWindow.ElectronWindow),
          destroyAll: record("destroy windows"),
        }),
        Logger.layer([], { mergeWithExisting: false }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  /** Emits a before-quit and says whether the lifecycle cancelled it. */
  const beforeQuit = () => {
    let prevented = false;
    const event = {
      preventDefault: () => {
        prevented = true;
      },
    } as Electron.Event;
    listeners.get("before-quit")?.(event);
    return prevented;
  };

  return { layer, listeners, calls, beforeQuit, shutdownRequested, shutdownComplete, quitCalled };
});

const register = Effect.gen(function* () {
  yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
});

describe("DesktopLifecycle", () => {
  it.effect("quits only after shutdown completes, destroying the windows first", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("darwin");
      yield* Effect.gen(function* () {
        yield* register;
        assert.isTrue(harness.beforeQuit());
        yield* Deferred.await(harness.shutdownRequested);
        // A second quit while the server stops waits for the same shutdown.
        assert.isTrue(harness.beforeQuit());
        assert.deepStrictEqual(harness.calls, ["destroy windows", "request shutdown"]);

        yield* Deferred.succeed(harness.shutdownComplete, undefined);
        yield* Deferred.await(harness.quitCalled);
        assert.deepStrictEqual(harness.calls, ["destroy windows", "request shutdown", "quit"]);
        // The quit the lifecycle asked for goes through.
        assert.isFalse(harness.beforeQuit());
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("holds a quit during the server stop, after the app's scope has closed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("darwin");
      yield* Effect.gen(function* () {
        const appScope = yield* Scope.make();
        yield* register.pipe(Scope.provide(appScope));
        assert.isTrue(harness.beforeQuit());
        yield* Deferred.await(harness.shutdownRequested);
        // The program ends on the shutdown request; the server stops in its finalizers.
        yield* Scope.close(appScope, Exit.void);
        assert.isTrue(harness.beforeQuit(), "a second Cmd-Q must not cut the server stop short");

        yield* Deferred.succeed(harness.shutdownComplete, undefined);
        yield* Deferred.await(harness.quitCalled);
        assert.deepStrictEqual(harness.calls, ["destroy windows", "request shutdown", "quit"]);
        assert.isFalse(harness.listeners.has("before-quit"));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each(["activate", "second-instance"])("%s brings the window back", (event) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("darwin");
      yield* Effect.gen(function* () {
        yield* register;
        const state = yield* DesktopState.DesktopState;
        harness.listeners.get(event)?.();
        yield* Ref.set(state.quitting, true);
        harness.listeners.get(event)?.();
        assert.deepStrictEqual(harness.calls, ["activate window"]);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect.each([
    { platform: "darwin", quits: false },
    { platform: "linux", quits: true },
    { platform: "win32", quits: true },
  ] as const)("the last window closing on $platform quits: $quits", ({ platform, quits }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(platform);
      yield* Effect.gen(function* () {
        yield* register;
        const state = yield* DesktopState.DesktopState;
        harness.listeners.get("window-all-closed")?.();
        // While a quit waits for the server, closing its windows must not quit again.
        yield* Ref.set(state.quitting, true);
        harness.listeners.get("window-all-closed")?.();
        assert.deepStrictEqual(harness.calls, quits ? ["quit"] : []);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );
});
