// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopStartupRecovery.ts.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type * as Electron from "electron";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";

const titleOf = (failure: BackendStartupFailure) =>
  failure.afterStart ? "Toolspell's server keeps stopping" : "Toolspell could not start";
// Buttons are plain links to this host; will-navigate cancels them and runs the action.
const ACTION_ORIGIN = "https://startup-recovery.invalid";
const ACTIONS = ["copy", "quit"] as const;
type Action = (typeof ACTIONS)[number];

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger(
  "desktop-startup-recovery",
);

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

const actionLink = (action: Action, label: string) =>
  `<a class="button" href="${ACTION_ORIGIN}/${action}">${escapeHtml(label)}</a>`;

/** A self-contained page in the web app's colours; it runs no script. */
const recoveryPage = (input: {
  readonly appVersion: string;
  readonly failure: BackendStartupFailure;
  readonly logPath: string;
}) => {
  const output = input.failure.output.trim();
  const title = escapeHtml(titleOf(input.failure));
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${title}</title><style>
:root{--bg:#ffffff;--fg:#0a0a0a;--muted:#737373;--line:#e5e5e5;--code:#f5f5f5}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0a;--fg:#fafafa;--muted:#a1a1a1;--line:#262626;--code:#171717}}
html,body{margin:0;height:100%;background:var(--bg);color:var(--fg)}
body{font:13px/1.5 system-ui,sans-serif;padding:28px;box-sizing:border-box;display:flex;flex-direction:column;gap:14px}
h1{font-size:18px;margin:0}p{margin:0}.muted{color:var(--muted)}
.actions{display:flex;gap:8px;flex-wrap:wrap}
.button{color:var(--fg);text-decoration:none;border:1px solid var(--line);border-radius:6px;padding:6px 12px}
pre{flex:1;min-height:60px;margin:0;overflow:auto;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:10px;font:11px/1.4 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
</style></head><body>
<h1>${title}</h1>
<p>${escapeHtml(input.failure.reason)}</p>
<div class="actions">${actionLink("copy", "Copy details")}${actionLink("quit", "Quit")}</div>
<pre>${escapeHtml(output.length > 0 ? output : "The server wrote no output.")}</pre>
<p class="muted">${escapeHtml(`Version ${input.appVersion}. Toolspell tries again in the background. The full log is in ${input.logPath}.`)}</p>
</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

/**
 * Shows a window of its own while the server keeps failing, before or after it first started, so
 * a broken build still says what went wrong; it closes once the server is ready and the main
 * window shows. In the background nothing pops up, and the log has it.
 */
export const listen: Effect.Effect<
  void,
  never,
  | DesktopState.DesktopState
  | DesktopEnvironment.DesktopEnvironment
  | DesktopObservability.DesktopBackendOutputLog
  | ElectronApp.ElectronApp
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | Scope.Scope
> = Effect.gen(function* () {
  const { primaryBackendStartup, quitting } = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const output = yield* DesktopObservability.DesktopBackendOutputLog;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const run = Effect.runForkWith(yield* Effect.context<never>());

  const windowRef = yield* Ref.make(Option.none<Electron.BrowserWindow>());
  // The failure that opened the window; later restarts in the same streak do not reload it.
  const failureRef = yield* Ref.make(Option.none<BackendStartupFailure>());

  const runAction = Effect.fn("DesktopStartupRecovery.runAction")(function* (action: Action) {
    yield* logInfo("Startup recovery action.", { action });
    switch (action) {
      case "copy": {
        const failure = yield* Ref.get(failureRef);
        if (Option.isNone(failure)) return;
        yield* electronShell.copyText(
          `${titleOf(failure.value)} (version ${environment.appVersion}, ${environment.platform}).\n${failure.value.reason}\n\n${failure.value.output}`,
        );
        return;
      }
      case "quit":
        yield* electronApp.quit;
        return;
    }
  });

  const isVisibleMain = Effect.map(
    electronWindow.main,
    Option.exists((main) => main.isVisible()),
  );

  const show = Effect.fn("DesktopStartupRecovery.show")(
    function* () {
      if (environment.background || (yield* Ref.get(quitting))) return;
      const failure = yield* Ref.get(failureRef);
      if (Option.isNone(failure)) return;
      const page = recoveryPage({
        appVersion: environment.appVersion,
        failure: failure.value,
        logPath: output.path,
      });
      const existing = yield* Ref.get(windowRef);
      if (Option.isSome(existing) && !existing.value.isDestroyed()) {
        // Still open from an earlier streak, while the main window stayed hidden.
        if (existing.value.webContents.getURL() !== page)
          existing.value.loadURL(page).catch(() => {});
        existing.value.show();
        existing.value.focus();
        return;
      }
      const window = yield* electronWindow.create({
        width: 640,
        height: 480,
        minWidth: 420,
        minHeight: 320,
        show: false,
        title: titleOf(failure.value),
        ...Option.match(environment.devIcons, {
          onNone: () => ({}),
          onSome: (icons) => ({ icon: icons.window }),
        }),
        autoHideMenuBar: true,
        backgroundColor: (yield* electronTheme.shouldUseDarkColors) ? "#0a0a0a" : "#ffffff",
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          javascript: false,
        },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        const action = ACTIONS.find((name) => url === `${ACTION_ORIGIN}/${name}`);
        if (action !== undefined) run(runAction(action));
      });
      window.once("ready-to-show", () => {
        if (!window.isDestroyed()) window.show();
      });
      window.once("closed", () => run(Ref.set(windowRef, Option.none())));
      yield* Ref.set(windowRef, Option.some(window));
      window.loadURL(page).catch(() => {});
      yield* logInfo("Startup recovery window shown.");
    },
    Effect.catch((error) => logWarning("Could not show the startup recovery window.", { error })),
  );

  const closeWhenMainReady = Effect.gen(function* () {
    if ((yield* SubscriptionRef.get(primaryBackendStartup))._tag !== "Ready") return;
    if (!(yield* isVisibleMain)) return;
    const window = yield* Ref.getAndSet(windowRef, Option.none());
    if (Option.isSome(window) && !window.value.isDestroyed()) window.value.close();
  });

  // The main window may show only after the server is ready, such as one opened from the Dock.
  yield* electronApp.on(
    "browser-window-created",
    (_event: Electron.Event, window: Electron.BrowserWindow) => {
      window.on("show", () => run(closeWhenMainReady));
    },
  );

  // Subscribed before this returns, so no change made after it is missed.
  const changes = yield* PubSub.subscribe(primaryBackendStartup.pubsub);
  yield* Stream.fromSubscription(changes).pipe(
    Stream.runForEach(
      Effect.fn("DesktopStartupRecovery.onStartupChange")(function* (startup) {
        if (startup._tag === "Ready") {
          // A later streak opens or refreshes the window again.
          yield* Ref.set(failureRef, Option.none());
          return yield* closeWhenMainReady;
        }
        if (startup._tag !== "Failing") return;
        if (Option.isSome(yield* Ref.get(failureRef))) return;
        const { _tag, ...failure } = startup;
        yield* Ref.set(failureRef, Option.some(failure));
        // The backend manager already logs each exit's reason.
        yield* logWarning("The server keeps failing; trying again.", {
          afterStart: failure.afterStart,
        });
        yield* show();
      }),
    ),
    Effect.forkScoped,
  );

  // macOS keeps running with no windows; the Dock icon must bring the error back.
  yield* electronApp.on("activate", () => run(show()));
});
