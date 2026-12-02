import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopThemeSource } from "@toolspell/contracts/desktop";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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

const APP = "toolspell-dev://app";
const LOAD_FAILED = /^toolspell(?:-dev)?:\/\/app\/__toolspell\/load-failed\?/;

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
  const frame = {
    minimized: false,
    maximized: false,
    bounds: { x: 410, y: 150, width: 1100, height: 780 },
    normalBounds: { x: 410, y: 150, width: 1100, height: 780 },
  };
  const window = {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => frame.minimized,
    isMaximized: () => frame.maximized,
    isFullScreen: () => false,
    getBounds: () => frame.bounds,
    getNormalBounds: () => frame.normalBounds,
    maximize: () => record("maximize"),
    restore: () => {
      frame.minimized = false;
      record("restore");
    },
    show: () => record("show"),
    focus: () => record("focus"),
    loadURL: (target: string) => {
      record(
        LOAD_FAILED.test(target)
          ? `show error: ${new URLSearchParams(target.replace(LOAD_FAILED, "")).get("reason")}`
          : `load ${target}`,
      );
      return Promise.resolve();
    },
    on: (name: string, listener: Listener) => windowListeners.set(name, listener),
    once: (name: string, listener: Listener) => windowListeners.set(name, listener),
    setBackgroundColor: (color: string) => record(`background ${color}`),
  } as unknown as Electron.BrowserWindow;
  return {
    window,
    frame,
    emit: (name: string, ...args: Array<unknown>) => contentsListeners.get(name)?.(...args),
    emitWindow: (name: string) => windowListeners.get(name)?.(),
    open: (target: string) => openHandler({ url: target }),
  };
};

const display = { x: 0, y: 0, width: 1920, height: 1080 };

interface WindowSetup {
  readonly background: boolean;
  readonly isDevelopment?: boolean;
  readonly settings?: DesktopAppSettings.DesktopSettings;
  readonly displays?: ReadonlyArray<Electron.Rectangle>;
}

const layerDesktopWindow = (
  input: WindowSetup & {
    readonly events: Queue.Queue<string>;
    readonly windows: Array<Electron.BrowserWindow>;
    readonly created: Array<Electron.BrowserWindowConstructorOptions>;
  },
) => {
  const record = (event: string) => Effect.sync(() => Queue.offerUnsafe(input.events, event));
  const electronWindow = Layer.effect(
    ElectronWindow.ElectronWindow,
    Effect.gen(function* () {
      const main = yield* Ref.make(Option.none<Electron.BrowserWindow>());
      return ElectronWindow.ElectronWindow.of({
        create: (options) =>
          Effect.suspend(() => {
            input.created.push(options);
            const window = input.windows.shift();
            return window === undefined ? Effect.die("no window left") : Effect.succeed(window);
          }),
        main: Ref.get(main),
        setMain: (window) => Ref.set(main, Option.some(window)),
        clearMain: () => Ref.set(main, Option.none()),
        destroyAll: Effect.void,
        displays: Effect.succeed(input.displays ?? [display]),
      });
    }),
  );
  // Each save the window asks for, as it lands.
  const settings = Layer.effect(
    DesktopAppSettings.DesktopAppSettings,
    Effect.gen(function* () {
      const inner = yield* DesktopAppSettings.DesktopAppSettings;
      return DesktopAppSettings.DesktopAppSettings.of({
        ...inner,
        setMainWindowBounds: (bounds, isMaximized) =>
          inner
            .setMainWindowBounds(bounds, isMaximized)
            .pipe(
              Effect.tap(() =>
                record(
                  `save ${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}${isMaximized ? " maximized" : ""}`,
                ),
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(DesktopAppSettings.layerTest(input.settings)));
  const capturedLogs = Logger.make(({ message }) => {
    Queue.offerUnsafe(input.events, `log ${String(Array.isArray(message) ? message[0] : message)}`);
  });
  return DesktopWindow.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layerTest({
          background: input.background,
          isDevelopment: input.isDevelopment ?? true,
        }),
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
        Layer.succeed(ElectronSession.ElectronSession, {
          ...unused(ElectronSession.ElectronSession),
          rewriteRequestHeaders: () => Effect.void,
        }),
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
        settings,
        Logger.layer([capturedLogs], { mergeWithExisting: false }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

/** A main window showing `url`, opened through the service. */
const openMain = (input: WindowSetup & { readonly url?: string }) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<string>();
    const fake = makeFakeWindow(events, () => input.url ?? `${APP}/`);
    const created: Array<Electron.BrowserWindowConstructorOptions> = [];
    const layer = layerDesktopWindow({ ...input, events, windows: [fake.window], created });
    const context = yield* Layer.build(layer);
    const desktopWindow = Context.get(context, DesktopWindow.DesktopWindow);
    const settings = Context.get(context, DesktopAppSettings.DesktopAppSettings);
    // Its callbacks run with the context that opened it, as the program does with its logger.
    yield* Effect.provide(desktopWindow.ensureMain, context);
    const appUrl = `${input.isDevelopment === false ? "toolspell" : "toolspell-dev"}://app/`;
    // It loads the app's own origin at once, whether or not the server is ready.
    let first = yield* Queue.take(events);
    if (first.startsWith("log ")) first = yield* Queue.take(events);
    assert.strictEqual(first, `load ${appUrl}`);
    return { ...fake, events, desktopWindow, settings, created, appUrl };
  });

const drain = (events: Queue.Queue<string>) => Queue.clear(events);

describe("DesktopWindow", () => {
  it.effect.each([
    { name: "stays on its own origin", url: `${APP}/jobs`, prevented: false, opened: [] },
    {
      name: "opens the server's origin in the browser",
      url: "http://127.0.0.1:4000/",
      prevented: true,
      opened: ["open http://127.0.0.1:4000/"],
    },
    {
      name: "never loads another build's scheme",
      url: "toolspell://app/",
      prevented: true,
      opened: [],
    },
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

  it.effect.each([
    { name: "in the main frame shows the error page", isMainFrame: true },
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
          url: `${APP}/settings`,
          isMainFrame,
          preventDefault: () => assert.fail("a redirect within the app was blocked"),
        });
        assert.isTrue(prevented);
        assert.deepStrictEqual(yield* drain(main.events), [
          "log Blocked a redirect.",
          ...(isMainFrame ? ["show error: It redirected to another origin."] : []),
        ]);
      }),
    ),
  );

  it.effect("in development, retries a load while Vite is not up, sooner first", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false });
        // A reload keeps its route; the scheme fails a load as ERR_FAILED while Vite is gone.
        const route = `${APP}/workspaces/abc?tab=jobs`;
        const failed = (code: number) =>
          main.emit("did-fail-load", {}, code, "ERR_FAILED", route, true);
        failed(-102);
        assert.deepStrictEqual(yield* drain(main.events), ["log The window failed to load."]);
        yield* TestClock.adjust("100 millis");
        assert.strictEqual(yield* Queue.take(main.events), `load ${route}`);
        failed(-2);
        yield* TestClock.adjust("249 millis");
        assert.deepStrictEqual(yield* drain(main.events), ["log The window failed to load."]);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(yield* Queue.take(main.events), `load ${route}`);
        // A load that succeeds starts the next streak at the shortest delay again.
        main.emit("did-finish-load");
        failed(-101);
        yield* TestClock.adjust("100 millis");
        assert.deepStrictEqual(yield* drain(main.events), [
          "log The window failed to load.",
          `load ${route}`,
        ]);
      }),
    ),
  );

  it.effect.each([
    { name: "a packaged window's failed load", isDevelopment: false, code: -102 },
    { name: "a failure no retry fixes in development", isDevelopment: true, code: -300 },
    // The scheme's handler threw: a bug, which loading again repeats.
    { name: "an unexpected failure in development", isDevelopment: true, code: -9 },
  ])("$name shows the error page, once", ({ isDevelopment, code }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false, isDevelopment });
        main.emit("did-fail-load", {}, code, "ERR_FAILED", main.appUrl, true);
        assert.deepStrictEqual(yield* drain(main.events), [
          "log The window failed to load.",
          `show error: ERR_FAILED (${code})`,
        ]);
        // The error page failing as well does not load it again.
        const errorPage = `${main.appUrl}__toolspell/load-failed?reason=x`;
        main.emit("did-fail-load", {}, code, "ERR_FAILED", errorPage, true);
        yield* TestClock.adjust("2 seconds");
        assert.deepStrictEqual(yield* drain(main.events), ["log The window failed to load."]);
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

  it.effect(
    "reloads a renderer in a crash loop, past 3 a minute once the oldest reload ages out",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const main = yield* openMain({ background: false });
          for (const reloadInMs of [500, 500, 500, 59_000]) {
            main.emit("render-process-gone", {}, { reason: "oom", exitCode: -536870904 });
            assert.strictEqual(
              yield* Queue.take(main.events),
              "log The window's renderer process ended; reloading.",
            );
            yield* TestClock.adjust(reloadInMs - 1);
            assert.deepStrictEqual(yield* drain(main.events), []);
            yield* TestClock.adjust(1);
            assert.strictEqual(yield* Queue.take(main.events), `load ${APP}/`);
          }
        }),
      ),
  );

  it.effect.each([
    {
      background: false,
      shown: [
        "log Toolspell's window stopped working. Its renderer process ended (launch-failed, exit code 1).",
        "dialog Toolspell's window stopped working.",
        `load ${APP}/`,
      ],
    },
    {
      background: true,
      shown: [
        "log Toolspell's window stopped working. Its renderer process ended (launch-failed, exit code 1).",
      ],
    },
  ])(
    "asks how to go on when the renderer cannot come back (background: $background)",
    ({ background, shown }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const main = yield* openMain({ background });
          main.emit("render-process-gone", {}, { reason: "launch-failed", exitCode: 1 });
          const events = yield* Effect.forEach(shown, () => Queue.take(main.events));
          assert.deepStrictEqual(events, shown);
          yield* TestClock.adjust("1 minute");
          assert.deepStrictEqual(yield* drain(main.events), []);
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
          main.frame.minimized = true;
          yield* main.desktopWindow.activate;
          assert.deepStrictEqual(yield* drain(main.events), shown);
        }),
      ),
  );

  const saved = { x: 80, y: 60, width: 1280, height: 840 };

  it.effect.each([
    {
      name: "saved bounds on a connected display, maximized again on first show",
      displays: [display],
      opened: { ...saved, minWidth: 400, minHeight: 360 },
      shown: ["maximize", "show"],
    },
    {
      name: "the default size for saved bounds on a display that is gone",
      displays: [{ x: 1920, y: 0, width: 1920, height: 1080 }],
      opened: { width: 1100, height: 780, minWidth: 400, minHeight: 360 },
      shown: ["maximize", "show"],
    },
  ])("opens at $name", ({ displays, opened, shown }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({
          background: false,
          displays,
          settings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            mainWindowBounds: saved,
            mainWindowMaximized: true,
          },
        });
        const { x, y, width, height, minWidth, minHeight } = main.created[0]!;
        assert.deepStrictEqual(
          Object.fromEntries(
            Object.entries({ x, y, width, height, minWidth, minHeight }).filter(
              ([, value]) => value !== undefined,
            ),
          ),
          opened,
        );
        yield* drain(main.events);
        main.emitWindow("ready-to-show");
        assert.deepStrictEqual(yield* drain(main.events), shown);
      }),
    ),
  );

  it.effect("saves the bounds once a move settles, and a maximized window's normal bounds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const displayTwo = { x: 1920, y: 0, width: 2560, height: 1440 };
        const main = yield* openMain({ background: false, displays: [display, displayTwo] });
        main.emitWindow("ready-to-show");
        yield* drain(main.events);
        main.frame.bounds = saved;
        main.emitWindow("move");
        main.emitWindow("move");
        yield* TestClock.adjust("499 millis");
        assert.deepStrictEqual(yield* drain(main.events), []);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(yield* Queue.take(main.events), "save 80,60 1280x840");

        // Maximized on the second display, its normal bounds still on the first.
        main.frame.maximized = true;
        main.frame.bounds = displayTwo;
        main.frame.normalBounds = { x: 220, y: 140, width: 1380, height: 920 };
        main.emitWindow("maximize");
        yield* TestClock.adjust("500 millis");
        assert.strictEqual(yield* Queue.take(main.events), "save 2140,140 1380x920 maximized");
      }),
    ),
  );

  it.effect("a flush saves at once, and a minimized window keeps the bounds it had", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false });
        main.emitWindow("ready-to-show");
        yield* drain(main.events);
        main.frame.bounds = saved;
        main.emitWindow("resize");
        yield* TestClock.adjust("250 millis");
        // Windows reports a minimized window at -32000.
        main.frame.minimized = true;
        main.frame.bounds = { x: -32_000, y: -32_000, width: 160, height: 28 };
        yield* main.desktopWindow.flushMainWindowBounds;
        assert.deepStrictEqual(yield* drain(main.events), ["save 80,60 1280x840"]);
        yield* TestClock.adjust("500 millis");
        assert.deepStrictEqual(yield* drain(main.events), []);
      }),
    ),
  );

  it.effect.each([
    {
      name: "saved bounds that fit no display",
      saved: { x: 2040, y: 80, width: 1320, height: 880 },
    },
    { name: "the default size on a first launch", saved: null },
  ])("writes nothing over $name until the person moves the window", ({ saved: before }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({
          background: false,
          settings: { ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS, mainWindowBounds: before },
        });
        // Events before the first show are the window's own setup.
        main.frame.bounds = { x: 0, y: 0, width: 1100, height: 780 };
        main.emitWindow("move");
        // The window manager places it as it shows, and reports that as a move.
        main.frame.bounds = { x: 410, y: 175, width: 1100, height: 780 };
        main.emitWindow("ready-to-show");
        main.emitWindow("move");
        yield* TestClock.adjust("500 millis");
        yield* main.desktopWindow.flushMainWindowBounds;
        assert.deepStrictEqual((yield* main.settings.get).mainWindowBounds, before);
        assert.notInclude((yield* drain(main.events)).join(), "save");

        main.frame.bounds = saved;
        main.emitWindow("move");
        yield* TestClock.adjust("500 millis");
        assert.strictEqual(yield* Queue.take(main.events), "save 80,60 1280x840");
      }),
    ),
  );

  it.effect("saves nothing for a window in the background", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: true });
        main.frame.bounds = saved;
        main.emitWindow("move");
        yield* TestClock.adjust("500 millis");
        yield* main.desktopWindow.flushMainWindowBounds;
        assert.deepStrictEqual(yield* drain(main.events), []);
      }),
    ),
  );
});
