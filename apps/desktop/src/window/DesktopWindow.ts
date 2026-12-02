// Adapted from T3 Code (MIT): apps/desktop/src/window/DesktopWindow.ts.
import type { DesktopThemeSource } from "@toolspell/contracts/desktop";
import { DesktopExternalUrl } from "@toolspell/contracts/desktopIpc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { scheduleRendererReload } from "../backend/restartPolicy.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import {
  getDesktopOrigin,
  getDesktopUrl,
  isDesktopAppUrl,
  isLoadFailedUrl,
  loadFailedUrl,
} from "../electron/ElectronProtocol.ts";
import * as ElectronSession from "../electron/ElectronSession.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { contextMenuTemplate } from "./contextMenu.ts";
import { normalBoundsOnWindowDisplay, resolveInitialMainWindowBounds } from "./mainWindowBounds.ts";
import { REMOTE_REQUEST_URL_PATTERNS, stripDesktopOriginHeaders } from "./RemoteRequestHeaders.ts";

/** --background in apps/web/src/styles.css, as hex. */
const BACKGROUND = { light: "#ffffff", dark: "#0a0a0a" };
const ERR_ABORTED = -3;
const RECOVERABLE_RENDERER_EXITS = new Set(["crashed", "oom", "killed", "abnormal-exit"]);
/** A drag or resize sends a stream of events; the bounds are saved once it settles. */
const BOUNDS_SAVE_DEBOUNCE = Duration.millis(500);
/** Dev Vite may not answer yet, or restart; the window tries again, sooner first. */
const DEVELOPMENT_LOAD_RETRY_DELAYS = [100, 250, 500, 1_000, 2_000].map((ms) =>
  Duration.millis(ms),
);
// Chromium's net errors for a server that is not there (yet): failed (the scheme's answer while
// Vite is gone), timed out, reset, refused, not resolved, offline, connection timed out. Not -9,
// a handler that threw, which loading again repeats.
const DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES = new Set([-2, -7, -101, -102, -105, -106, -118]);

const { logWarning, logInfo } = makeComponentLogger("desktop-window");

export class DesktopWindow extends Context.Service<
  DesktopWindow,
  {
    /** Startup opens the main window once; from then on activation may bring it back. */
    readonly ensureMain: Effect.Effect<void, ElectronWindow.ElectronWindowCreateError>;
    /** Shows the window, or opens a new one; in the background it is never shown. */
    readonly activate: Effect.Effect<void, ElectronWindow.ElectronWindowCreateError>;
    /** Opens an http(s) link in the system browser, which in the background would come to the front. */
    readonly openExternal: (
      url: string,
    ) => Effect.Effect<void, ElectronShell.ElectronShellOpenExternalError>;
    readonly syncAppearance: Effect.Effect<void>;
    /** The window follows `source`, also after a relaunch. */
    readonly setTheme: (
      source: DesktopThemeSource,
    ) => Effect.Effect<void, ElectronTheme.ElectronThemeSetSourceError>;
    /** Saves the main window's bounds now, before a quit destroys it. */
    readonly flushMainWindowBounds: Effect.Effect<void>;
  }
>()("@toolspell/desktop/window/DesktopWindow") {}

const decodeExternalUrl = Schema.decodeUnknownOption(DesktopExternalUrl);

interface SavedBounds {
  readonly bounds: DesktopAppSettings.DesktopWindowBounds;
  readonly isMaximized: boolean;
}

const sameBounds = Schema.toEquivalence(DesktopAppSettings.DesktopWindowBounds);

// did-fail-load already reports a failed load, so its rejected promise adds nothing.
const ignoreLoadFailure = () => {};

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "about:blank";
  }
};

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronSession = yield* ElectronSession.ElectronSession;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const { background, isDevelopment } = environment;
  const appUrl = getDesktopUrl(isDevelopment);
  const mainWindowMutex = yield* Semaphore.make(1);
  const opened = yield* Ref.make(false);
  const flushBounds = yield* Ref.make<Effect.Effect<void>>(Effect.void);

  const windowBackground = Effect.map(
    electronTheme.shouldUseDarkColors,
    (dark) => BACKGROUND[dark ? "dark" : "light"],
  );

  /** The app's own scheme and host; its port-free origin never changes. */
  const isAppUrl = (url: string) => isDesktopAppUrl(url, isDevelopment);

  const openExternal = Effect.fn("DesktopWindow.openExternal")(function* (url: string) {
    if (background) {
      return yield* logInfo("Not opening a link in the background.", {
        origin: originOf(url),
      });
    }
    yield* electronShell
      .openExternal(url)
      .pipe(
        Effect.tapError((error) =>
          logWarning("Could not open a link.", { origin: originOf(url), error }),
        ),
      );
  });

  const openLink = (window: Electron.BrowserWindow, url: string) =>
    openExternal(url).pipe(
      Effect.catchTags({
        ElectronShellOpenExternalError: () =>
          electronDialog
            .showMessageBox(
              { type: "warning", message: "Toolspell could not open the link.", detail: url },
              window,
            )
            .pipe(Effect.ignore),
      }),
    );

  /** Loads the app; the web app waits for the server itself. */
  const loadApp: Effect.Effect<void> = Effect.gen(function* () {
    const target = yield* electronWindow.main;
    if (Option.isNone(target) || target.value.isDestroyed()) return;
    target.value.loadURL(appUrl).catch(ignoreLoadFailure);
  }).pipe(Effect.withSpan("DesktopWindow.loadApp"));

  const reveal = (window: Electron.BrowserWindow) =>
    Effect.sync(() => {
      if (background) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    });

  const readDisplays = electronWindow.displays.pipe(
    Effect.catchTags({
      ElectronWindowOperationError: (error) =>
        Effect.as(
          logWarning("Could not read the connected displays.", { error }),
          [] as ReadonlyArray<Electron.Rectangle>,
        ),
    }),
  );

  /**
   * Saves the window's bounds once the person moves or resizes it, after the move settles, and
   * on close. Until then nothing is written: not the default size, not the window manager's own
   * placement at the first show, and not over saved bounds the window could not open at, so a
   * display that comes back gets the window back. Returns what to run once the window shows.
   */
  const trackBounds = Effect.fn("DesktopWindow.trackBounds")(function* (
    window: Electron.BrowserWindow,
    saved: DesktopAppSettings.DesktopSettings,
  ) {
    const run = Effect.runForkWith(yield* Effect.context<never>());
    // Undefined until the window shows; the bounds it shows at are not the person's change.
    let shownAt: Option.Option<SavedBounds> | undefined;
    let changed = false;
    let last = Option.none<SavedBounds>();
    let debounce: Fiber.Fiber<void> | undefined;
    let write: Fiber.Fiber<void> | undefined;

    const read = Effect.gen(function* () {
      if (window.isDestroyed()) return Option.none<SavedBounds>();
      // A minimized window reports stale bounds on some platforms (macOS: the frame before a
      // move; Windows: -32000), so it keeps the bounds seen before it was minimized.
      if (window.isMinimized()) return last;
      const isMaximized = window.isMaximized();
      const bounds =
        isMaximized || window.isFullScreen()
          ? normalBoundsOnWindowDisplay(
              window.getNormalBounds(),
              window.getBounds(),
              yield* readDisplays,
            )
          : window.getBounds();
      last = Option.map(
        DesktopAppSettings.decodeMainWindowBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        }),
        (valid) => ({ bounds: valid, isMaximized }),
      );
      return last;
    });

    const save = Effect.gen(function* () {
      if (!changed) return;
      const state = yield* read;
      if (Option.isNone(state)) return;
      write = yield* desktopSettings
        .setMainWindowBounds(state.value.bounds, state.value.isMaximized)
        .pipe(
          Effect.asVoid,
          Effect.catch((error) => logWarning("Could not save the window's bounds.", { error })),
          Effect.forkDetach,
        );
    });
    const cancelDebounce = Effect.suspend(() => {
      const fiber = debounce;
      debounce = undefined;
      return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
    });
    const schedule = Effect.gen(function* () {
      if (shownAt === undefined) return;
      const state = yield* read;
      if (Option.isNone(state)) return;
      const asShown = Option.exists(
        shownAt,
        (at) =>
          sameBounds(state.value.bounds, at.bounds) && state.value.isMaximized === at.isMaximized,
      );
      if (!changed && asShown) return;
      changed = true;
      yield* cancelDebounce;
      debounce = yield* Effect.sleep(BOUNDS_SAVE_DEBOUNCE).pipe(
        Effect.andThen(save),
        Effect.forkDetach,
      );
    });
    const flush = cancelDebounce.pipe(
      Effect.andThen(save),
      Effect.andThen(Effect.suspend(() => (write === undefined ? Effect.void : Fiber.join(write)))),
    );

    window.on("resize", () => run(schedule));
    window.on("move", () => run(schedule));
    window.on("maximize", () => run(schedule));
    window.on("unmaximize", () => run(schedule));
    window.on("close", () => run(flush));
    yield* Ref.set(flushBounds, flush);
    return Effect.gen(function* () {
      if (shownAt !== undefined) return;
      // A maximize asked for at the show may land after it.
      shownAt = Option.map(yield* read, (state) => ({
        ...state,
        isMaximized: saved.mainWindowMaximized,
      }));
    });
  });

  const createMain = Effect.gen(function* () {
    // Electron calls back outside any fiber; the caller's context keeps the run's log annotations.
    const run = Effect.runForkWith(yield* Effect.context<never>());
    const settings = yield* desktopSettings.get;
    const initialBounds = resolveInitialMainWindowBounds(
      settings.mainWindowBounds,
      yield* readDisplays,
    );
    if (settings.mainWindowBounds !== null && initialBounds !== settings.mainWindowBounds) {
      yield* logWarning(
        "The saved window bounds fit no connected display; opening at the default size.",
      );
    }
    const window = yield* electronWindow.create({
      ...initialBounds,
      minWidth: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.width,
      minHeight: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.height,
      title: "Toolspell",
      ...Option.match(environment.devIcons, {
        onNone: () => ({}),
        onSome: (icons) => ({ icon: icons.window }),
      }),
      show: false,
      backgroundColor: yield* windowBackground,
      autoHideMenuBar: true,
      webPreferences: {
        preload: environment.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        additionalArguments: [`--toolspell-version=${environment.appVersion}`],
        // A hidden window keeps rendering, so screenshots and timers work in the background.
        backgroundThrottling: !background,
      },
    });
    const contents = window.webContents;

    // A hidden window has no bounds of the person's to keep.
    const trackFromShow = background ? Effect.void : yield* trackBounds(window, settings);
    let shown = false;
    const revealOnce = () => {
      if (shown || window.isDestroyed()) return;
      shown = true;
      if (settings.mainWindowMaximized) window.maximize();
      window.show();
      run(trackFromShow);
    };
    if (!background) {
      window.once("ready-to-show", revealOnce);
      // Some Linux window managers never send ready-to-show.
      if (environment.platform === "linux") contents.once("did-finish-load", revealOnce);
    }

    const load = (url: string) => {
      if (!window.isDestroyed()) window.loadURL(url).catch(ignoreLoadFailure);
    };
    const showLoadFailure = (reason: string) => load(loadFailedUrl(isDevelopment, reason));

    const openIfExternal = (url: string) => {
      const external = decodeExternalUrl(url);
      if (Option.isSome(external)) run(openLink(window, external.value.href));
    };

    // Links leave the app for the system browser; the window only shows Toolspell.
    contents.setWindowOpenHandler(({ url }) => {
      openIfExternal(url);
      return { action: "deny" };
    });
    contents.on("will-navigate", (event, url) => {
      if (isAppUrl(url)) return;
      event.preventDefault();
      openIfExternal(url);
    });

    // A redirect is a navigation will-navigate never sees; it must not leave the app's origin either.
    contents.on("will-redirect", (details) => {
      if (isAppUrl(details.url)) return;
      details.preventDefault();
      run(logWarning("Blocked a redirect.", { origin: originOf(details.url) }));
      if (details.isMainFrame) showLoadFailure("It redirected to another origin.");
    });

    let retryIndex = 0;
    let retry: Fiber.Fiber<void> | undefined;
    // The route that failed, so a retry keeps it.
    let retryUrl = appUrl;
    const clearRetry = () => {
      const fiber = retry;
      retry = undefined;
      if (fiber !== undefined) run(Fiber.interrupt(fiber));
    };
    const scheduleRetry = (url: string) => {
      retryUrl = url;
      if (retry !== undefined) return undefined;
      const delay =
        DEVELOPMENT_LOAD_RETRY_DELAYS[
          Math.min(retryIndex, DEVELOPMENT_LOAD_RETRY_DELAYS.length - 1)
        ]!;
      retryIndex += 1;
      retry = run(
        Effect.sleep(delay).pipe(
          Effect.andThen(
            Effect.sync(() => {
              retry = undefined;
              load(retryUrl);
            }),
          ),
        ),
      );
      return Duration.toMillis(delay);
    };
    contents.on("did-finish-load", () => {
      if (!isAppUrl(contents.getURL())) return;
      clearRetry();
      retryIndex = 0;
    });

    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      // A load another load replaced reports ERR_ABORTED; that is not a failure.
      if (!isMainFrame || code === ERR_ABORTED) return;
      // In development, Vite may not be up yet; packaged files on disk do not come back by waiting.
      const retryInMs =
        isDevelopment &&
        DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES.has(code) &&
        isAppUrl(url) &&
        !isLoadFailedUrl(url, isDevelopment)
          ? scheduleRetry(url)
          : undefined;
      run(
        logWarning("The window failed to load.", {
          code,
          description,
          origin: originOf(url),
          ...(retryInMs === undefined ? {} : { retryInMs }),
        }),
      );
      if (retryInMs === undefined && retry === undefined && !isLoadFailedUrl(url, isDevelopment)) {
        showLoadFailure(`${description} (${code})`);
      }
    });

    let rendererReloads: ReadonlyArray<number> = [];
    const onRendererGone = Effect.fn("DesktopWindow.onRendererGone")(function* (
      details: Electron.RenderProcessGoneDetails,
    ) {
      if (RECOVERABLE_RENDERER_EXITS.has(details.reason)) {
        const reload = scheduleRendererReload(rendererReloads, yield* Clock.currentTimeMillis);
        rendererReloads = reload.reloads;
        yield* logWarning("The window's renderer process ended; reloading.", {
          reason: details.reason,
          exitCode: details.exitCode,
          reloadInMs: reload.reloadInMs,
        });
        yield* Effect.sleep(Duration.millis(reload.reloadInMs));
        if (!window.isDestroyed()) yield* loadApp;
        return;
      }
      const detail = `Its renderer process ended (${details.reason}, exit code ${details.exitCode}).`;
      yield* logWarning(`Toolspell's window stopped working. ${detail}`);
      if (background) return;
      const { response } = yield* electronDialog.showMessageBox(
        {
          type: "error",
          message: "Toolspell's window stopped working.",
          detail,
          buttons: ["Reload", "Quit"],
          defaultId: 0,
          cancelId: 0,
        },
        window,
      );
      yield* response === 0 ? loadApp : electronApp.quit;
    });
    contents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit" || window.isDestroyed()) return;
      run(
        onRendererGone(details).pipe(
          Effect.catchTags({
            ElectronDialogShowMessageBoxError: (error) =>
              logWarning("Could not ask how to recover the window.", { error }),
          }),
        ),
      );
    });

    contents.on("context-menu", (_event, params) => {
      if (background) return;
      const template = contextMenuTemplate(contents, params, (text) =>
        run(electronShell.copyText(text)),
      );
      run(electronMenu.popupTemplate({ window, template }));
    });

    // Desktop IPC answers only the main window, so it is registered before its page can call.
    yield* electronWindow.setMain(window);
    const windowScope = yield* Scope.make();
    yield* electronSession
      .rewriteRequestHeaders(REMOTE_REQUEST_URL_PATTERNS, (details) =>
        stripDesktopOriginHeaders(
          {
            desktopOrigin: getDesktopOrigin(isDevelopment),
            mainWebContentsId: contents.id,
            devServerOrigin: Option.getOrUndefined(environment.devWebOrigin),
            isDevelopment,
          },
          details,
        ),
      )
      .pipe(Scope.provide(windowScope));
    window.on("closed", () => {
      clearRetry();
      run(
        Scope.close(windowScope, Exit.void).pipe(Effect.andThen(electronWindow.clearMain(window))),
      );
    });
    load(appUrl);
  }).pipe(Effect.withSpan("DesktopWindow.createMain"));

  const showOrCreateMain = Effect.gen(function* () {
    if (yield* Ref.get(state.quitting)) return;
    const main = yield* electronWindow.main;
    if (Option.isSome(main)) return yield* reveal(main.value);
    yield* createMain;
  }).pipe(mainWindowMutex.withPermits(1));

  return DesktopWindow.of({
    ensureMain: Ref.set(opened, true).pipe(
      Effect.andThen(showOrCreateMain),
      Effect.withSpan("DesktopWindow.ensureMain"),
    ),
    // Before startup opens the window, Electron is not ready to create one.
    activate: Effect.gen(function* () {
      if (yield* Ref.get(opened)) yield* showOrCreateMain;
    }).pipe(Effect.withSpan("DesktopWindow.activate")),
    openExternal,
    syncAppearance: Effect.gen(function* () {
      const main = yield* electronWindow.main;
      if (Option.isSome(main)) main.value.setBackgroundColor(yield* windowBackground);
    }).pipe(Effect.withSpan("DesktopWindow.syncAppearance")),
    setTheme: Effect.fn("DesktopWindow.setTheme")(function* (source) {
      if (source === (yield* electronTheme.source)) return;
      yield* electronTheme.setSource(source);
      yield* desktopSettings
        .setTheme(source)
        .pipe(Effect.catch((error) => logWarning("Could not remember the theme.", { error })));
    }),
    flushMainWindowBounds: Effect.flatten(Ref.get(flushBounds)).pipe(
      Effect.withSpan("DesktopWindow.flushMainWindowBounds"),
    ),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
