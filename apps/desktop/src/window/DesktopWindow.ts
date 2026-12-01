// Adapted from T3 Code (MIT): apps/desktop/src/window/DesktopWindow.ts.
import type { DatabaseMigrationProgress } from "@toolspell/contracts";
import { AUTH_SESSION_PATH, type DesktopThemeSource } from "@toolspell/contracts/desktop";
import { DesktopExternalUrl } from "@toolspell/contracts/desktopIpc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Mac from "effect/crypto/Mac";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { proveDevWeb } from "../backend/readiness.ts";
import { takeRendererReload } from "../backend/restartPolicy.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronSession from "../electron/ElectronSession.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { contextMenuTemplate } from "./contextMenu.ts";
import { normalBoundsOnWindowDisplay, resolveInitialMainWindowBounds } from "./mainWindowBounds.ts";

/** --background and --muted-foreground in apps/web/src/styles.css, as hex. */
const COLORS = {
  light: { background: "#ffffff", text: "#737373" },
  dark: { background: "#0a0a0a", text: "#a1a1a1" },
};
const ERR_ABORTED = -3;
const RENDERER_RELOAD_DELAY = Duration.millis(500);
const RECOVERABLE_RENDERER_EXITS = new Set(["crashed", "oom", "killed", "abnormal-exit"]);
/** A drag or resize sends a stream of events; the bounds are saved once it settles. */
const BOUNDS_SAVE_DEBOUNCE = Duration.millis(500);

const { logInfo, logWarning } = makeComponentLogger("desktop-window");

class DesktopSessionStatusError extends Schema.TaggedError<DesktopSessionStatusError>()(
  "DesktopSessionStatusError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.origin} did not report its session status.`;
  }
}

const SessionStatus = Schema.Struct({ authenticated: Schema.optionalKey(Schema.Boolean) });
const decodeSessionStatus = Schema.decodeUnknownOption(SessionStatus);

export class DesktopWindow extends Context.Service<
  DesktopWindow,
  {
    /** Startup opens the main window once; from then on activation may bring it back. */
    readonly ensureMain: Effect.Effect<void, ElectronWindow.ElectronWindowCreateError>;
    /** Shows the window, or opens a new one; in the background it is never shown. */
    readonly activate: Effect.Effect<void, ElectronWindow.ElectronWindowCreateError>;
    /** A restarted server keeps the window: its session cookie stays valid and the client reconnects. */
    /** A run is ready; the window pairs with the token `bootstrapToken` derives at that time. */
    readonly handleBackendReady: (
      bootstrapToken: Effect.Effect<Redacted.Redacted<string>>,
    ) => Effect.Effect<void>;
    readonly handleBackendNotReady: Effect.Effect<void>;
    /** Opens an http(s) link in the system browser, which in the background would come to the front. */
    readonly openExternal: (
      url: string,
    ) => Effect.Effect<void, ElectronShell.ElectronShellOpenExternalError>;
    readonly syncAppearance: Effect.Effect<void>;
    /** The window and the pages shown before the app loads follow `source`, also after a relaunch. */
    readonly setTheme: (
      source: DesktopThemeSource,
    ) => Effect.Effect<void, ElectronTheme.ElectronThemeSetSourceError>;
    /** Saves the main window's bounds now, before a quit destroys it. */
    readonly flushMainWindowBounds: Effect.Effect<void>;
  }
>()("@toolspell/desktop/window/DesktopWindow") {}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A self-contained page in the web app's colours; Electron maps nativeTheme to the media query. */
const localPage = (body: string) => {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Toolspell</title><style>
html,body{margin:0;height:100%;background:${COLORS.light.background};color:${COLORS.light.text}}
@media (prefers-color-scheme:dark){html,body{background:${COLORS.dark.background};color:${COLORS.dark.text}}}
body{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;font:14px system-ui,sans-serif;text-align:center;-webkit-user-select:none;user-select:none}
a{color:inherit;border:1px solid currentColor;border-radius:6px;padding:6px 14px;text-decoration:none}
</style></head><body>${body}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

const startupPage = (migration: DatabaseMigrationProgress | null) =>
  localPage(
    migration === null
      ? "Starting Toolspell…"
      : `Upgrading the database (${migration.current} of ${migration.total})…`,
  );

const decodeExternalUrl = Schema.decodeUnknownOption(DesktopExternalUrl);

interface SavedBounds {
  readonly bounds: DesktopAppSettings.DesktopWindowBounds;
  readonly isMaximized: boolean;
}

const sameBounds = Schema.toEquivalence(DesktopAppSettings.DesktopWindowBounds);

const isLocalPage = (url: string) => url.startsWith("data:");

// did-fail-load already reports a failed load, so its rejected promise adds nothing.
const ignoreLoadFailure = () => {};

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "about:blank";
  }
};

const showStartupPage = (
  window: Electron.BrowserWindow,
  migration: DatabaseMigrationProgress | null,
) => {
  const page = startupPage(migration);
  if (window.webContents.getURL() !== page) window.loadURL(page).catch(ignoreLoadFailure);
};

/** Its link only has to navigate: the window intercepts it and loads the app again. */
const showRetryPage = (window: Electron.BrowserWindow, reason: string, origin: string) => {
  const page = localPage(
    `<div>Toolspell could not load.</div><div>${escapeHtml(reason)}</div><a href="${escapeHtml(origin)}/">Try again</a>`,
  );
  window.loadURL(page).catch(ignoreLoadFailure);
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
  const devWebProof = yield* Effect.context<
    HttpClient.HttpClient | SecureRandom.SecureRandom | Mac.Mac
  >();
  const { background } = environment;
  const mainWindowMutex = yield* Semaphore.make(1);
  const opened = yield* Ref.make(false);
  const flushBounds = yield* Ref.make<Effect.Effect<void>>(Effect.void);

  const windowBackground = Effect.map(
    electronTheme.shouldUseDarkColors,
    (dark) => COLORS[dark ? "dark" : "light"].background,
  );

  /** Electron needs the answer inside its event, so this one is synchronous. */
  const isAppUrl = (url: string) => {
    const origins = Ref.getUnsafe(state.origins);
    if (Option.isNone(origins)) return false;
    try {
      return new URL(url).origin === origins.value.web;
    } catch {
      return false;
    }
  };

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

  /** Pair only when this profile has no live session, so restarts do not pile up sessions. */
  const entryPath = Effect.fn("DesktopWindow.entryPath")(function* (
    origin: string,
    bootstrapToken: Effect.Effect<Redacted.Redacted<string>>,
  ) {
    const response = yield* electronSession.fetch(`${origin}${AUTH_SESSION_PATH}`, {
      credentials: "include",
      redirect: "error",
    });
    const body = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new DesktopSessionStatusError({ origin, cause }),
    });
    const authenticated = Option.exists(
      decodeSessionStatus(body),
      (status) => status.authenticated === true,
    );
    if (authenticated) return "/";
    // Derived now: the token the run started with may be from an earlier time window.
    return `/pair#token=${Redacted.value(yield* bootstrapToken)}`;
  });

  /** Loads the app, or the startup page while the server is not ready. */
  const loadApp: Effect.Effect<void> = Effect.gen(function* () {
    const target = yield* electronWindow.main;
    if (Option.isNone(target)) return;
    const window = target.value;
    const origins = yield* Ref.get(state.origins);
    const token = yield* Ref.get(state.bootstrapToken);
    if (Option.isNone(origins) || Option.isNone(token)) {
      return showStartupPage(window, yield* SubscriptionRef.get(state.databaseMigrationProgress));
    }
    const { server, web } = origins.value;
    yield* Effect.gen(function* () {
      if (web !== server) {
        yield* proveDevWeb(web, environment.devWebSecret).pipe(Effect.provide(devWebProof));
      }
      // The run that was ready may have exited while Vite was proving itself.
      if (Option.isNone(yield* Ref.get(state.bootstrapToken))) return;
      const url = `${web}${yield* entryPath(web, token.value)}`;
      // did-fail-load reports a failed load with the retry page.
      if (!window.isDestroyed()) yield* Effect.promise(() => window.loadURL(url).catch(() => {}));
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (!window.isDestroyed()) showRetryPage(window, error.message, web);
        }),
      ),
    );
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
      if (isLocalPage(contents.getURL())) {
        event.preventDefault();
        run(loadApp);
        return;
      }
      if (isAppUrl(url)) return;
      event.preventDefault();
      openIfExternal(url);
    });

    // A redirect is a navigation will-navigate never sees; it must not leave the app's origin either.
    contents.on("will-redirect", (details) => {
      if (isAppUrl(details.url)) return;
      details.preventDefault();
      run(logWarning("Blocked a redirect.", { origin: originOf(details.url) }));
      if (details.isMainFrame) {
        showRetryPage(window, "It redirected to another origin.", originOf(details.url));
      }
    });

    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      // A load another load replaced reports ERR_ABORTED; that is not a failure.
      if (!isMainFrame || code === ERR_ABORTED || isLocalPage(url)) return;
      showRetryPage(window, `${description} (${code})`, originOf(url));
    });

    let rendererReloads: ReadonlyArray<number> = [];
    const onRendererGone = Effect.fn("DesktopWindow.onRendererGone")(function* (
      details: Electron.RenderProcessGoneDetails,
    ) {
      const budget = takeRendererReload(rendererReloads, yield* Clock.currentTimeMillis);
      rendererReloads = budget.reloads;
      if (budget.allowed && RECOVERABLE_RENDERER_EXITS.has(details.reason)) {
        yield* Effect.sleep(RENDERER_RELOAD_DELAY);
        if (!window.isDestroyed()) yield* loadApp;
        return;
      }
      const detail = `Its renderer process ended (${details.reason}, exit code ${details.exitCode}).`;
      if (background) {
        return yield* logWarning(`Toolspell's window stopped working. ${detail}`);
      }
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

    showStartupPage(window, yield* SubscriptionRef.get(state.databaseMigrationProgress));
    yield* electronWindow.setMain(window);
    window.on("closed", () => run(electronWindow.clearMain(window)));
    // Proving dev Vite can take minutes; activation must not wait behind it.
    if (Option.isSome(yield* Ref.get(state.bootstrapToken))) run(loadApp);
  }).pipe(Effect.withSpan("DesktopWindow.createMain"));

  // A starting server's database upgrade shows on the startup page, step by step. Subscribed
  // now, so no change is missed; the first item is the value now, which a new window reads.
  const migrationChanges = yield* PubSub.subscribe(state.databaseMigrationProgress.pubsub);
  yield* Stream.fromSubscription(migrationChanges).pipe(
    Stream.drop(1),
    Stream.runForEach((migration) =>
      Effect.gen(function* () {
        const main = yield* electronWindow.main;
        if (Option.isNone(main) || main.value.isDestroyed()) return;
        if (Option.isSome(yield* Ref.get(state.bootstrapToken))) return;
        if (isLocalPage(main.value.webContents.getURL())) showStartupPage(main.value, migration);
      }),
    ),
    Effect.forkScoped,
  );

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
    handleBackendReady: Effect.fn("DesktopWindow.handleBackendReady")(function* (bootstrapToken) {
      yield* Ref.set(state.bootstrapToken, Option.some(bootstrapToken));
      const main = yield* electronWindow.main;
      if (Option.isSome(main) && !isAppUrl(main.value.webContents.getURL())) yield* loadApp;
    }),
    handleBackendNotReady: Ref.set(state.bootstrapToken, Option.none()).pipe(
      Effect.withSpan("DesktopWindow.handleBackendNotReady"),
    ),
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
