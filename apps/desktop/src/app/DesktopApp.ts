// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopApp.ts.
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import { choosePort, LOOPBACK, readRememberedPort, rememberPort } from "../backend/port.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronSession from "../electron/ElectronSession.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { DESKTOP_IPC, isTrustedSender, parseExternalUrl, parseThemeSource } from "../ipc.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import { describeCause, STARTUP_FAILURE_TITLE } from "./DesktopStartupFailure.ts";
import * as DesktopUncaughtErrors from "./DesktopUncaughtErrors.ts";

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");
const { logWarning, logError } = DesktopObservability.makeComponentLogger("desktop-app");

export class DesktopBridgeUntrustedSenderError extends Schema.TaggedError<DesktopBridgeUntrustedSenderError>()(
  "DesktopBridgeUntrustedSenderError",
  { channel: Schema.String },
) {
  override get message(): string {
    return "Only the Toolspell window may use the desktop bridge.";
  }
}

export class DesktopDevelopmentPortRequiredError extends Schema.TaggedError<DesktopDevelopmentPortRequiredError>()(
  "DesktopDevelopmentPortRequiredError",
  {},
) {
  override get message(): string {
    return "TOOLSPELL_PORT is missing; start the app with vp run dev:desktop.";
  }
}

export class DesktopBridgeInvalidArgumentError extends Schema.TaggedError<DesktopBridgeInvalidArgumentError>()(
  "DesktopBridgeInvalidArgumentError",
  { channel: Schema.Literals([DESKTOP_IPC.openExternal, DESKTOP_IPC.setTheme]) },
) {
  override get message(): string {
    return this.channel === DESKTOP_IPC.openExternal
      ? "Only http and https links open in the browser."
      : "The theme must be system, light, or dark.";
  }
}

/** What the work Electron's callbacks start needs. */
type CallbackServices =
  | FileSystem.FileSystem
  | DesktopEnvironment.DesktopEnvironment
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog;

const makeRunId = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return (yield* random.uuidV4()).replaceAll("-", "").slice(0, 12);
});

const withLogPath = (detail: string, logPath: string) =>
  `${detail}\n\nThe full log is in ${logPath}.`;

/**
 * Ends the app on an error it cannot recover from. In the background nothing native pops up; in
 * the foreground the error box says where the full log is.
 */
const showFatal = Effect.fn("DesktopApp.showFatal")(function* (input: {
  readonly title: string;
  readonly detail: string;
  /** None when the log would not help, such as for a problem outside this app. */
  readonly logPath: Option.Option<string>;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  if (yield* Ref.getAndSet(state.quitting, true)) return;
  // The detail can hold the server's raw output; the caller logs the failure as a cause instead.
  yield* logError(input.title);
  if (!environment.background) {
    yield* electronDialog.showErrorBox(
      input.title,
      Option.match(input.logPath, {
        onNone: () => input.detail,
        onSome: (logPath) => withLogPath(input.detail, logPath),
      }),
    );
  }
  yield* electronApp.quit;
});

const reportFatalStartup = Effect.fn("DesktopApp.reportFatalStartup")(function* (
  stage: string,
  cause: Cause.Cause<unknown>,
) {
  const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  yield* logStartupError("fatal startup error", { stage }, cause);
  yield* showFatal({
    title: STARTUP_FAILURE_TITLE,
    detail: describeCause(cause),
    logPath: Option.some(
      environment.path.join(identity.logDir, DesktopObservability.DESKTOP_LOG_FILE),
    ),
  });
});

const fatalStartupCause =
  (stage: string) =>
  <E>(cause: Cause.Cause<E>) =>
    reportFatalStartup(stage, cause).pipe(Effect.andThen(Effect.failCause(cause)));

/** Another server holds the home, so this app's server cannot start; retrying cannot fix that. */
const reportHomeInUse = Effect.fn("DesktopApp.reportHomeInUse")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const owner = yield* DesktopHomeOwner.readHomeOwner();
  yield* logWarning("Another server holds the home.", { owner: Option.getOrNull(owner) });
  yield* showFatal({
    title: "This Toolspell data is in use",
    detail: DesktopHomeOwner.homeInUseMessage(environment.serverHome, owner),
    logPath: Option.none(),
  });
});

/** Runs the app until a quit asks it to stop; the server stops before the services release. */
const session = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const state = yield* DesktopState.DesktopState;
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const backend = yield* DesktopBackendManager.DesktopBackendManager;
  const output = yield* DesktopObservability.DesktopBackendOutputLog;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const electronSession = yield* ElectronSession.ElectronSession;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const uncaughtErrors = yield* DesktopUncaughtErrors.DesktopUncaughtErrors;
  const { path } = environment;
  // Electron calls back outside any fiber; this context keeps the run's log annotations.
  const context = yield* Effect.context<CallbackServices>();
  const run = Effect.runForkWith(context);

  const keepTrying = Effect.fn("DesktopApp.keepTrying")(function* (failures: number) {
    if (yield* Ref.get(state.quitting)) return false;
    if (environment.background) {
      yield* logWarning("The server keeps stopping; trying again without asking.", { failures });
      return true;
    }
    const detail = `It stopped ${failures} times in a row.\n\n${yield* output.tail}`;
    const main = yield* electronWindow.main;
    const { response } = yield* electronDialog.showMessageBox(
      {
        type: "error",
        message: "Toolspell's server keeps stopping.",
        detail: withLogPath(detail, output.path),
        buttons: ["Keep Trying", "Quit"],
        defaultId: 0,
        cancelId: 1,
      },
      Option.getOrUndefined(main),
    );
    if (response === 0) return true;
    yield* electronApp.quit;
    return false;
  });

  const onBackendFatal = Effect.fn("DesktopApp.onBackendFatal")(function* (
    error: DesktopBackendManager.DesktopBackendFatalError,
  ) {
    if (error._tag === "DesktopBackendHomeInUseError") return yield* reportHomeInUse();
    yield* logError("The server failed.", { serverLog: output.path }, Cause.fail(error));
    yield* showFatal({
      title:
        error._tag === "DesktopBackendSupervisorError"
          ? "Toolspell's server could not start"
          : "Toolspell's server did not start",
      detail: `${error.message}\n\n${yield* output.tail}`,
      logPath: Option.some(output.path),
    });
  });

  const resolvePort = Effect.gen(function* () {
    if (Option.isSome(environment.configuredPort)) return environment.configuredPort.value;
    // Vite proxies to the dev runner's port, so a development app must not pick its own.
    if (environment.isDevelopment) return yield* new DesktopDevelopmentPortRequiredError();
    const file = path.join(environment.userDataPath, "server-port.json");
    const remembered = yield* readRememberedPort(file);
    const port = yield* choosePort(remembered);
    if (!Option.contains(remembered, port)) {
      yield* rememberPort(file, port).pipe(
        Effect.catch((error) => logWarning("Could not remember the port.", { port, error })),
      );
    }
    return port;
  });

  const trustedFrame = Effect.gen(function* () {
    const main = yield* electronWindow.main;
    const origins = yield* Ref.get(state.origins);
    if (Option.isNone(main) || Option.isNone(origins)) return undefined;
    const { webContents } = main.value;
    return { webContents, mainFrame: webContents.mainFrame, origin: origins.value.web };
  });

  const assertTrusted = Effect.fn("DesktopApp.assertTrusted")(function* (
    event: Electron.IpcMainInvokeEvent,
    channel: string,
  ) {
    if (!isTrustedSender(event, yield* trustedFrame)) {
      return yield* new DesktopBridgeUntrustedSenderError({ channel });
    }
  });

  const setTheme = Effect.fn("DesktopApp.setTheme")(function* (
    event: Electron.IpcMainInvokeEvent,
    raw: unknown,
  ) {
    yield* assertTrusted(event, DESKTOP_IPC.setTheme);
    const source = parseThemeSource(raw);
    if (source === undefined) {
      return yield* new DesktopBridgeInvalidArgumentError({ channel: DESKTOP_IPC.setTheme });
    }
    if (source === (yield* electronTheme.source)) return;
    yield* electronTheme.setSource(source);
    yield* desktopSettings
      .setTheme(source)
      .pipe(Effect.catch((error) => logWarning("Could not remember the theme.", { error })));
  });

  const openExternalFromBridge = Effect.fn("DesktopApp.openExternalFromBridge")(function* (
    event: Electron.IpcMainInvokeEvent,
    raw: unknown,
  ) {
    yield* assertTrusted(event, DESKTOP_IPC.openExternal);
    const url = parseExternalUrl(raw);
    if (url === undefined) {
      return yield* new DesktopBridgeInvalidArgumentError({ channel: DESKTOP_IPC.openExternal });
    }
    yield* desktopWindow.openExternal(url);
  });

  // ipcMain.handle needs a Promise; the typed error rejects it with its own message.
  const handle = (
    channel: string,
    handler: (
      event: Electron.IpcMainInvokeEvent,
      raw: unknown,
    ) => Effect.Effect<void, Error, CallbackServices>,
  ): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync(() =>
        Electron.ipcMain.handle(channel, (event, raw: unknown) =>
          Effect.runPromiseWith(context)(handler(event, raw)),
        ),
      ),
      () => Effect.sync(() => Electron.ipcMain.removeHandler(channel)),
    );

  const registerProcessHooks = Effect.gen(function* () {
    // A launcher such as the dev supervisor holds stdin open; when it dies, even by SIGKILL, the
    // app quits and so stops its server.
    if (environment.exitWithStdin) {
      const quit = () => run(electronApp.quit);
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          process.stdin.once("end", quit).once("close", quit).once("error", quit).resume(),
        ),
        () =>
          Effect.sync(() => process.stdin.off("end", quit).off("close", quit).off("error", quit)),
      );
    }
    yield* uncaughtErrors.reportToLog;
  });

  const start = Effect.gen(function* () {
    // The app uses no browser permission yet; each one a feature needs gets allowed by name.
    yield* electronSession.denyAllPermissions;
    yield* applicationMenu.configure;
    yield* identity.configureDock;
    yield* electronTheme.setSource((yield* desktopSettings.get).theme);
    yield* handle(DESKTOP_IPC.openExternal, openExternalFromBridge);
    yield* handle(DESKTOP_IPC.setTheme, setTheme);
    yield* logStartupInfo("Launch mode.", {
      mode: environment.launchMode,
      reason: environment.launchReason,
    });
    yield* desktopWindow.ensureMain;

    // A server started while another holds the home can only exit with 78; a quick relaunch
    // waits for the previous app's server to finish stopping.
    if (!(yield* DesktopHomeOwner.awaitHomeRelease())) return yield* reportHomeInUse();
    const port = yield* resolvePort;
    if (yield* Ref.get(state.quitting)) return;
    const server = `http://${LOOPBACK}:${port}`;
    const web = Option.getOrElse(environment.devWebOrigin, () => server);
    yield* Ref.set(state.origins, Option.some({ server, web }));
    // Between runs another process may hold the port; the open app's reconnects and reloads must
    // not hand it the session cookie.
    yield* electronSession.cancelRequestsWhile(
      [`${web}/*`, `${web.replace(/^http/, "ws")}/*`],
      () => Option.isNone(Ref.getUnsafe(state.pairingToken)),
    );
    yield* backend.start({
      port,
      onReady: desktopWindow.handleBackendReady,
      onExit: desktopWindow.handleBackendNotReady,
      onFatal: (error) => onBackendFatal(error).pipe(Effect.provide(context)),
      keepTrying: (failures) =>
        keepTrying(failures).pipe(
          Effect.catchTags({
            ElectronDialogShowMessageBoxError: (error) =>
              Effect.as(logWarning("Could not ask whether to keep trying.", { error }), true),
          }),
        ),
    });
  }).pipe(Effect.withSpan("DesktopApp.start"));

  // Quit can outrun the layers' release; the server stops here, before any service goes away.
  yield* Effect.addFinalizer(() => backend.stop);
  const startup = Effect.gen(function* () {
    yield* registerProcessHooks;
    yield* desktopSettings.load;
    yield* lifecycle.register;
    yield* electronApp.whenReady.pipe(
      Effect.withSpan("desktop.electron.whenReady"),
      Effect.catchCause(fatalStartupCause("whenReady")),
    );
    yield* logStartupInfo("app ready");
    yield* start.pipe(Effect.catchCause(fatalStartupCause("bootstrap")));
  });
  // A quit while startup still waits, for Electron or a port, ends it there.
  yield* startup.pipe(
    Effect.andThen(shutdown.awaitRequest),
    Effect.raceFirst(shutdown.awaitRequest),
  );
});

export const program = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ runId });
    yield* session;
  }),
).pipe(Effect.withSpan("desktop.app"));
