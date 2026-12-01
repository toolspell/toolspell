import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopThemeSource } from "@toolspell/contracts/desktop";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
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
  let localPage = "";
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
      if (target.startsWith("data:")) localPage = decodeURIComponent(target);
      record(target.startsWith("data:") ? "load local page" : `load ${target}`);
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
    /** The text of the local page it loaded last. */
    localPage: () => localPage,
  };
};

const display = { x: 0, y: 0, width: 1920, height: 1080 };

interface WindowSetup {
  readonly background: boolean;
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
        // The session check finds no session, so loading the app pairs.
        Layer.succeed(ElectronSession.ElectronSession, {
          ...unused(ElectronSession.ElectronSession),
          fetch: () => Effect.succeed(Response.json({ authenticated: false, scopes: [] })),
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
const openMain = (input: WindowSetup & { readonly url?: string }) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<string>();
    const fake = makeFakeWindow(events, () => input.url ?? `${WEB}/`);
    const created: Array<Electron.BrowserWindowConstructorOptions> = [];
    const layer = layerDesktopWindow({ ...input, events, windows: [fake.window], created });
    const context = yield* Layer.build(layer);
    const state = Context.get(context, DesktopState.DesktopState);
    yield* Ref.set(state.origins, Option.some({ server: WEB, web: WEB }));
    const desktopWindow = Context.get(context, DesktopWindow.DesktopWindow);
    const settings = Context.get(context, DesktopAppSettings.DesktopAppSettings);
    // Its callbacks run with the context that opened it, as the program does with its logger.
    yield* Effect.provide(desktopWindow.ensureMain, context);
    yield* Queue.take(events); // the startup page
    return { ...fake, events, desktopWindow, settings, created, state };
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

  it.effect("the startup page shows the server's database upgrade step by step", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false, url: "data:text/html,starting" });
        yield* SubscriptionRef.set(main.state.databaseMigrationProgress, { current: 2, total: 7 });
        assert.strictEqual(yield* Queue.take(main.events), "load local page");
        assert.include(main.localPage(), "Upgrading the database (2 of 7)");
        yield* SubscriptionRef.set(main.state.databaseMigrationProgress, null);
        assert.strictEqual(yield* Queue.take(main.events), "load local page");
        assert.include(main.localPage(), "Starting Toolspell");
      }),
    ),
  );

  it.effect("pairs with the desktop token of the time it pairs, not of the run's start", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const main = yield* openMain({ background: false, url: "data:text/html,startup" });
        const bootstrapToken = Clock.currentTimeMillis.pipe(
          Effect.map((now) => Redacted.make(`token-at-${now}`)),
        );
        yield* main.desktopWindow.handleBackendReady(bootstrapToken);
        assert.strictEqual(yield* Queue.take(main.events), `load ${WEB}/pair#token=token-at-0`);
        // Hours later, such as after its session expired, it pairs with a fresh token.
        yield* TestClock.adjust(Duration.hours(13));
        main.emit("will-navigate", { preventDefault: () => undefined }, `${WEB}/`);
        assert.strictEqual(
          yield* Queue.take(main.events),
          `load ${WEB}/pair#token=token-at-${Duration.toMillis(Duration.hours(13))}`,
        );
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
