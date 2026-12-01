import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";

type Listener = (...args: Array<any>) => void;

const failing = (output: string, afterStart = false) =>
  ({
    _tag: "Failing",
    afterStart,
    reason: afterStart
      ? "The server stopped after starting (code 1)."
      : "The server could not start (code 1).",
    output,
  }) as const;

/** The app as the recovery window sees it; `events` holds what it did, in order. */
const makeHarness = Effect.fn(function* (options: { readonly background: boolean }) {
  const events = yield* Queue.unbounded<string>();
  const record = (event: string) => Queue.offerUnsafe(events, event);
  const appListeners = new Map<string, Listener>();
  const mainListeners = new Map<string, Listener>();
  const recoveryContents = new Map<string, Listener>();
  const main = {
    isVisible: () => true,
    on: (name: string, listener: Listener) => mainListeners.set(name, listener),
  } as unknown as Electron.BrowserWindow;
  const recovery = {
    isDestroyed: () => false,
    loadURL: (url: string) => {
      record(`load ${decodeURIComponent(url)}`);
      return Promise.resolve();
    },
    once: () => undefined,
    show: () => record("show"),
    focus: () => record("focus"),
    close: () => record("close"),
    webContents: {
      setWindowOpenHandler: (handler: () => unknown) => record(`open ${JSON.stringify(handler())}`),
      on: (name: string, listener: Listener) => recoveryContents.set(name, listener),
    },
  } as unknown as Electron.BrowserWindow;

  const layer = Layer.mergeAll(
    DesktopState.layer,
    DesktopEnvironment.layerTest({ background: options.background, appVersion: "1.2.3" }),
    Layer.mock(DesktopObservability.DesktopBackendOutputLog, { path: "/logs/server.log" }),
    Layer.mock(ElectronApp.ElectronApp, {
      on: (name, listener) => Effect.sync(() => appListeners.set(name, listener as Listener)),
      quit: Effect.sync(() => record("quit")),
    }),
    Layer.mock(ElectronShell.ElectronShell, {
      copyText: (text) => Effect.sync(() => record(`copy ${text}`)),
    }),
    Layer.mock(ElectronTheme.ElectronTheme, { shouldUseDarkColors: Effect.succeed(false) }),
    Layer.mock(ElectronWindow.ElectronWindow, {
      main: Effect.succeedSome(main),
      create: () => Effect.sync(() => (record("create"), recovery)),
    }),
    Logger.layer(
      [
        Logger.make(({ message }) =>
          record(`log ${String(Array.isArray(message) ? message[0] : message)}`),
        ),
      ],
      { mergeWithExisting: false },
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  /** Follows a link in the recovery page and says whether the window stayed where it was. */
  const navigate = (url: string) => {
    let prevented = false;
    recoveryContents.get("will-navigate")?.({ preventDefault: () => (prevented = true) }, url);
    return prevented;
  };
  const showMain = () => {
    appListeners.get("browser-window-created")?.({}, main);
    mainListeners.get("show")?.();
  };
  return { layer, events, navigate, showMain, appListeners };
});

const setStartup = (startup: DesktopState.PrimaryBackendStartup) =>
  Effect.gen(function* () {
    const state = yield* DesktopState.DesktopState;
    yield* SubscriptionRef.set(state.primaryBackendStartup, startup);
  });

describe("DesktopStartupRecovery", () => {
  it.effect("shows the first failure until the server is ready, then closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ background: false });
      yield* Effect.gen(function* () {
        yield* DesktopStartupRecovery.listen;
        yield* setStartup(failing("Failure details"));
        const shown = yield* Effect.forEach([1, 2, 3, 4], () => Queue.take(harness.events));
        assert.deepStrictEqual(shown.slice(0, 3), [
          "log The server keeps failing; trying again.",
          "create",
          'open {"action":"deny"}',
        ]);
        assert.include(shown[3], "<h1>Toolspell could not start</h1>");
        assert.include(shown[3], "The server could not start (code 1).");
        assert.include(shown[3], "Failure details");
        assert.include(shown[3], "The full log is in /logs/server.log.");

        // Later failures keep the first one's details.
        yield* setStartup(failing("Other output"));
        yield* setStartup({ _tag: "Ready" });
        assert.deepStrictEqual(
          yield* Queue.take(harness.events),
          "log Startup recovery window shown.",
        );
        assert.strictEqual(yield* Queue.take(harness.events), "close");
        assert.deepStrictEqual(yield* Queue.clear(harness.events), []);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("copies the details and quits from the window's links, and follows no other", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ background: false });
      yield* Effect.gen(function* () {
        yield* DesktopStartupRecovery.listen;
        yield* setStartup(failing("Failure details"));
        // The warning, create, the open handler, the page, and the log that it shows.
        yield* Effect.forEach([1, 2, 3, 4, 5], () => Queue.take(harness.events));

        assert.isTrue(harness.navigate("https://startup-recovery.invalid/copy"));
        assert.strictEqual(yield* Queue.take(harness.events), "log Startup recovery action.");
        assert.strictEqual(
          yield* Queue.take(harness.events),
          "copy Toolspell could not start (version 1.2.3, darwin).\nThe server could not start (code 1).\n\nFailure details",
        );
        assert.isTrue(harness.navigate("https://example.com/"));
        assert.isTrue(harness.navigate("https://startup-recovery.invalid/quit"));
        assert.deepStrictEqual(
          [yield* Queue.take(harness.events), yield* Queue.take(harness.events)],
          ["log Startup recovery action.", "quit"],
        );
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("opens no window in the background", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ background: true });
      yield* Effect.gen(function* () {
        yield* DesktopStartupRecovery.listen;
        yield* setStartup(failing("Failure details"));
        assert.strictEqual(
          yield* Queue.take(harness.events),
          "log The server keeps failing; trying again.",
        );
        // The Dock icon asks again; still nothing opens.
        harness.appListeners.get("activate")?.();
        harness.showMain();
        assert.deepStrictEqual(yield* Queue.clear(harness.events), []);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("shows each streak of a server that keeps stopping after it started", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ background: false });
      yield* Effect.gen(function* () {
        yield* DesktopStartupRecovery.listen;
        yield* setStartup({ _tag: "Ready" });
        for (const output of ["First streak", "Second streak"]) {
          yield* setStartup(failing(output, true));
          // The warning, create, the open handler, the page, and the log that it shows.
          const shown = yield* Effect.forEach([1, 2, 3, 4, 5], () => Queue.take(harness.events));
          assert.strictEqual(shown[1], "create");
          assert.include(shown[3], "<h1>Toolspell&#39;s server keeps stopping</h1>");
          assert.include(shown[3], "The server stopped after starting (code 1).");
          assert.include(shown[3], output);
          yield* setStartup({ _tag: "Ready" });
          assert.strictEqual(yield* Queue.take(harness.events), "close");
        }
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );
});
