import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopThemeSource } from "@toolspell/contracts/desktop";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import type * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronSession from "../electron/ElectronSession.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const WEB = "http://127.0.0.1:4000";

const unused = <S>(_tag: { readonly Service: S }) => ({}) as S;

type Listener = (...args: Array<any>) => unknown;

/** What the app did, in order, as one line per observable act. */
const makeFakeWindow = (events: Queue.Queue<string>, url: () => string) => {
  const windowListeners = new Map<string, Listener>();
  const contentsListeners = new Map<string, Listener>();
  let openHandler: Listener = () => undefined;
  const record = (event: string) => {
    Queue.offerUnsafe(events, event);
  };
  const webContents = {
    getURL: url,
    on: (name: string, listener: Listener) => contentsListeners.set(name, listener),
    once: (name: string, listener: Listener) => contentsListeners.set(name, listener),
    setWindowOpenHandler: (handler: Listener) => {
      openHandler = handler;
    },
  };
  let minimized = true;
  const window = {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => minimized,
    restore: () => {
      minimized = false;
      record("restore");
    },
    show: () => record("show"),
    focus: () => record("focus"),
    loadURL: (target: string) => {
      record(target.startsWith("data:") ? "load local page" : `load ${target}`);
      return Promise.resolve();
    },
    on: (name: string, listener: Listener) => windowListeners.set(name, listener),
    once: (name: string, listener: Listener) => windowListeners.set(name, listener),
    setBackgroundColor: (color: string) => record(`background ${color}`),
  } as unknown as Electron.BrowserWindow;
  return {
    window,
    emit: (name: string, ...args: Array<unknown>) => contentsListeners.get(name)?.(...args),
    emitWindow: (name: string) => windowListeners.get(name)?.(),
    open: (target: string) => openHandler({ url: target }),
  };
};

const layerDesktopWindow = (input: {
  readonly background: boolean;
  readonly events: Queue.Queue<string>;
  readonly windows: Array<Electron.BrowserWindow>;
}) => {
  const record = (event: string) => Effect.sync(() => Queue.offerUnsafe(input.events, event));
  const electronWindow = Layer.effect(
    ElectronWindow.ElectronWindow,
    Effect.gen(function* () {
      const main = yield* Ref.make(Option.none<Electron.BrowserWindow>());
      return ElectronWindow.ElectronWindow.of({
        create: () =>
          Effect.suspend(() => {
            const window = input.windows.shift();
            return window === undefined ? Effect.die("no window left") : Effect.succeed(window);
          }),
        main: Ref.get(main),
        setMain: (window) => Ref.set(main, Option.some(window)),
        clearMain: () => Ref.set(main, Option.none()),
        destroyAll: Effect.void,
      });
    }),
  );
  const capturedLogs = Logger.make(({ message }) => {
    Queue.offerUnsafe(input.events, `log ${String(Array.isArray(message) ? message[0] : message)}`);
  });
  return DesktopWindow.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layerTest({ background: input.background }),
        DesktopState.layer,
        electronWindow,
        Layer.succeed(ElectronApp.ElectronApp, {
          ...unused(ElectronApp.ElectronApp),
          quit: record("quit"),
        }),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          ...unused(ElectronDialog.ElectronDialog),
          showMessageBox: (options) =>
            record(`dialog ${options.message}`).pipe(
              Effect.as({ response: 0, checkboxChecked: false }),
            ),
        }),
        Layer.succeed(ElectronMenu.ElectronMenu, unused(ElectronMenu.ElectronMenu)),
        Layer.succeed(ElectronSession.ElectronSession, unused(ElectronSession.ElectronSession)),
        Layer.succeed(ElectronShell.ElectronShell, {
          ...unused(ElectronShell.ElectronShell),
          openExternal: (url) => record(`open ${url}`),
        }),
        Layer.effect(
          ElectronTheme.ElectronTheme,
          Effect.gen(function* () {
            const source = yield* Ref.make<DesktopThemeSource>("system");
            return ElectronTheme.ElectronTheme.of({
              ...unused(ElectronTheme.ElectronTheme),
              source: Ref.get(source),
              setSource: (next) =>
                Ref.set(source, next).pipe(Effect.andThen(record(`theme ${next}`))),
              shouldUseDarkColors: Effect.succeed(false),
            });
          }),
        ),
        DesktopAppSettings.layerTest(),
        Layer.succeed(HttpClient.HttpClient, unused(HttpClient.HttpClient)),
        Layer.succeed(Mac.Mac, unused(Mac.Mac)),
        Layer.succeed(SecureRandom.SecureRandom, unused(SecureRandom.SecureRandom)),
        Logger.layer([capturedLogs], { mergeWithExisting: false }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

/** A main window showing `url`, opened through the service with the app's origins known. */
const openMain = (input: { readonly background: boolean; readonly url?: string }) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<string>();
    const fake = makeFakeWindow(events, () => input.url ?? `${WEB}/`);
    const layer = layerDesktopWindow({ ...input, events, windows: [fake.window] });
    const context = yield* Layer.build(layer);
    const state = Context.get(context, DesktopState.DesktopState);
    yield* Ref.set(state.origins, Option.some({ server: WEB, web: WEB }));
    const desktopWindow = Context.get(context, DesktopWindow.DesktopWindow);
    const settings = Context.get(context, DesktopAppSettings.DesktopAppSettings);
    // Its callbacks run with the context that opened it, as the program does with its logger.
    yield* Effect.provide(desktopWindow.ensureMain, context);
    yield* Queue.take(events); // the startup page
    return { ...fake, events, desktopWindow, settings };
  });

const drain = (events: Queue.Queue<string>) => Queue.clear(events);

describe("DesktopWindow", () => {
  it.effect.each([
    { name: "stays on its own origin", url: `${WEB}/jobs`, prevented: false, opened: [] },
    {
      name: "opens other http(s) origins in the browser",
      url: "https://example.com/docs",
      prevented: true,
      opened: ["open https://example.com/docs"],
    },
    { name: "never opens other schemes", url: "file:///etc/passwd", prevented: true, opened: [] },
  ])("will-navigate $name", ({ url, prevented, opened }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false });
        let wasPrevented = false;
        main.emit("will-navigate", { preventDefault: () => (wasPrevented = true) }, url);
        assert.strictEqual(wasPrevented, prevented);
        assert.deepStrictEqual(yield* drain(main.events), opened);
      }),
    ),
  );

  it.effect("a link on the startup or retry page loads the app again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false, url: "data:text/html,retry" });
        let prevented = false;
        main.emit("will-navigate", { preventDefault: () => (prevented = true) }, `${WEB}/`);
        assert.isTrue(prevented);
        // Without a ready server, loading the app shows the startup page.
        assert.strictEqual(yield* Queue.take(main.events), "load local page");
      }),
    ),
  );

  it.effect.each([
    { name: "in the main frame shows the retry page", isMainFrame: true },
    { name: "in a subframe only stops it", isMainFrame: false },
  ])("a redirect to another origin $name", ({ isMainFrame }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false });
        let prevented = false;
        main.emit("will-redirect", {
          url: "https://elsewhere.example/",
          isMainFrame,
          preventDefault: () => (prevented = true),
        });
        main.emit("will-redirect", {
          url: `${WEB}/pair`,
          isMainFrame,
          preventDefault: () => assert.fail("a redirect within the app was blocked"),
        });
        assert.isTrue(prevented);
        assert.deepStrictEqual(yield* drain(main.events), [
          "log Blocked a redirect.",
          ...(isMainFrame ? ["load local page"] : []),
        ]);
      }),
    ),
  );

  it.effect("setTheme applies a changed theme and remembers it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false });
        yield* main.desktopWindow.setTheme("dark");
        yield* main.desktopWindow.setTheme("dark");
        assert.deepStrictEqual(yield* drain(main.events), ["theme dark"]);
        assert.strictEqual((yield* main.settings.get).theme, "dark");
      }),
    ),
  );

  it.effect.each([
    { background: false, opened: ["open https://example.com/"] },
    { background: true, opened: ["log Not opening a link in the background."] },
  ])(
    "window.open is denied and opens http(s) only in the foreground (background: $background)",
    ({ background, opened }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const main = yield* openMain({ background });
          assert.deepStrictEqual(main.open("https://example.com/"), { action: "deny" });
          assert.deepStrictEqual(main.open("javascript:alert(1)"), { action: "deny" });
          assert.deepStrictEqual(yield* drain(main.events), opened);
        }),
      ),
  );

  it.effect.each([
    { background: false, outOfBudget: "dialog Toolspell's window stopped working." },
    {
      background: true,
      outOfBudget:
        "log Toolspell's window stopped working. Its renderer process ended (crashed, exit code 1).",
    },
  ])(
    "reloads a crashed renderer 3 times a minute, then asks (background: $background)",
    ({ background, outOfBudget }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const main = yield* openMain({ background });
          const crash = () =>
            main.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
          crash();
          crash();
          crash();
          crash();
          assert.strictEqual(yield* Queue.take(main.events), outOfBudget);
          // The dialog's Reload loads at once; the budgeted reloads wait for the delay.
          if (!background) assert.strictEqual(yield* Queue.take(main.events), "load local page");
          assert.deepStrictEqual(yield* drain(main.events), []);
          yield* TestClock.adjust("500 millis");
          const reloads = yield* Effect.forEach([1, 2, 3], () => Queue.take(main.events));
          assert.deepStrictEqual(reloads, [
            "load local page",
            "load local page",
            "load local page",
          ]);
          yield* TestClock.adjust("1 minute");
          crash();
          yield* TestClock.adjust("500 millis");
          assert.strictEqual(yield* Queue.take(main.events), "load local page");
        }),
      ),
  );

  it.effect.each([
    { background: false, shown: ["restore", "show", "focus"] },
    { background: true, shown: [] },
  ])(
    "activate brings the window back only in the foreground (background: $background)",
    ({ background, shown }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const main = yield* openMain({ background });
          yield* main.desktopWindow.activate;
          assert.deepStrictEqual(yield* drain(main.events), shown);
        }),
      ),
  );
});
