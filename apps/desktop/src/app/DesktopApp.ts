// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopApp.ts.
import type { DesktopLocalBackend } from "@toolspell/contracts/desktop";
import * as Cause from "effect/Cause";
import type * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import { choosePort, LOOPBACK } from "../backend/port.ts";
import { proveDevWeb } from "../backend/readiness.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSession from "../electron/ElectronSession.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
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
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopUncaughtErrors from "./DesktopUncaughtErrors.ts";

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");
const { logWarning, logError } = DesktopObservability.makeComponentLogger("desktop-app");

export class DesktopDevelopmentPortRequiredError extends Schema.TaggedError<DesktopDevelopmentPortRequiredError>()(
  "DesktopDevelopmentPortRequiredError",
  {},
) {
  override get message(): string {
    return "TOOLSPELL_PORT is missing; start the app with vp run dev:desktop.";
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
  const electronSession = yield* ElectronSession.ElectronSession;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const uncaughtErrors = yield* DesktopUncaughtErrors.DesktopUncaughtErrors;
  const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const { path } = environment;
  // Electron calls back outside any fiber; this context keeps the run's log annotations.
  const context = yield* Effect.context<CallbackServices>();
  const devWebProofServices = yield* Effect.context<
    HttpClient.HttpClient | SecureRandom.SecureRandom | Mac.Mac
  >();
  const run = Effect.runForkWith(context);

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
    return yield* choosePort;
  });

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

  /** Serves the window's origin: Vite in development once it proves itself, else the built client. */
  const registerProtocol = (backendOrigin: string) =>
    electronProtocol.registerDesktopProtocol({
      scheme: ElectronProtocol.getDesktopScheme(environment.isDevelopment),
      source: Option.match(environment.devWebOrigin, {
        onNone: () => ({ _tag: "Assets", directory: environment.clientAssetsDir }) as const,
        onSome: (origin) =>
          ({
            _tag: "DevServer",
            origin,
            prove: proveDevWeb(origin, environment.devWebSecret).pipe(
              Effect.tapError((error) => logWarning("Dev Vite did not prove itself.", { error })),
              Effect.provide(devWebProofServices),
            ),
          }) as const,
      }),
      environmentOrigins: [backendOrigin],
      logPath: path.join(identity.logDir, DesktopObservability.DESKTOP_LOG_FILE),
    });

  const start = Effect.gen(function* () {
    // The app uses no browser permission yet; each one a feature needs gets allowed by name.
    yield* electronSession.denyAllPermissions;
    yield* applicationMenu.configure;
    yield* identity.configureDock;
    yield* electronTheme.setSource((yield* desktopSettings.get).theme);
    yield* installDesktopIpcHandlers();
    yield* logStartupInfo("Launch mode.", {
      mode: environment.launchMode,
      reason: environment.launchReason,
    });

    // Chosen once per launch and kept across restarts: the window's policy and the bridge rely on it.
    const port = yield* resolvePort;
    const backendOrigin = `http://${LOOPBACK}:${port}`;
    const socketOrigin = `ws://${LOOPBACK}:${port}`;
    const readyBackend: DesktopLocalBackend = {
      httpBaseUrl: `${backendOrigin}/`,
      wsBaseUrl: `${socketOrigin}/`,
      // In development the server serves no client; browsers open Vite.
      ...Option.match(environment.devWebOrigin, {
        onNone: () => ({}),
        onSome: (origin) => ({ webBaseUrl: `${origin}/` }),
      }),
    };
    yield* registerProtocol(backendOrigin);
    // Between runs another process may hold the port; the window's reconnects must not hand it
    // the bearer token.
    yield* electronSession.cancelRequestsWhile([`${backendOrigin}/*`, `${socketOrigin}/*`], () =>
      Option.isNone(SubscriptionRef.getUnsafe(state.readyBackend)),
    );
    // The window's origin needs no server, so it opens while the home may still be busy.
    yield* desktopWindow.ensureMain;
    // A server started while another holds the home can only exit with 78; a quick relaunch
    // waits for the previous app's server to finish stopping.
    if (!(yield* DesktopHomeOwner.awaitHomeRelease())) return yield* reportHomeInUse();
    if (yield* Ref.get(state.quitting)) return;
    yield* backend.start({
      port,
      onReady: SubscriptionRef.set(state.readyBackend, Option.some(readyBackend)).pipe(
        Effect.andThen(SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" })),
      ),
      onExit: SubscriptionRef.set(state.readyBackend, Option.none()),
      onFatal: (error) => onBackendFatal(error).pipe(Effect.provide(context)),
      onStartupFailure: (failure) =>
        SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Failing", ...failure }),
      onMigrationProgress: (progress) =>
        SubscriptionRef.set(state.databaseMigrationProgress, progress),
    });
    // The window asks for this token first; minting it once the run is ready saves a round trip.
    yield* localAuth.getBearerToken(Option.none()).pipe(
      Effect.catch((error) => logWarning("Could not sign in to the server.", { error })),
      Effect.forkScoped,
    );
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
    yield* DesktopStartupRecovery.listen;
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
