// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopAppIdentity.ts.
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export class DesktopAppIdentity extends Context.Service<
  DesktopAppIdentity,
  {
    /** Where the desktop and server logs go, resolved once Electron knows the app's name. */
    readonly logDir: string;
    /** Needs a ready app: the Dock ignores an icon set earlier. */
    readonly configureDock: Effect.Effect<void>;
  }
>()("@toolspell/desktop/app/DesktopAppIdentity") {}

/** Ends the program with exit code 0: the other instance carries on. */
const yieldToRunningInstance = Effect.failCause(
  Cause.annotate(Cause.interrupt(), Context.make(Runtime.InterruptExitCode, 0)),
);

/**
 * Runs before Electron is ready, without yielding: Chromium reads the name and userData when it
 * starts. Identity comes before the single-instance lock, which lives in userData like every
 * profile file.
 */
const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  yield* electronApp.setName(environment.appName);
  yield* electronApp.setPath("userData", environment.userDataPath);
  // One app instance per profile: a second would start a second server on the same data. Quit is
  // asynchronous, so stop here before the rest of the app is built.
  if (!(yield* electronApp.requestSingleInstanceLock)) {
    yield* electronApp.quit;
    return yield* yieldToRunningInstance;
  }
  yield* electronApp.setAppLogsPath(Option.getOrUndefined(environment.logDir));
  yield* electronApp.setAboutPanelOptions({
    applicationName: environment.appName,
    applicationVersion: environment.appVersion,
    version: `Electron ${environment.electronVersion}`,
  });
  const logDir = yield* electronApp.getPath("logs");

  return DesktopAppIdentity.of({
    logDir,
    configureDock: Effect.gen(function* () {
      if (environment.background || environment.platform !== "darwin") return;
      yield* Option.match(environment.devIcons, {
        onNone: () => Effect.void,
        onSome: (icons) => electronApp.setDockIcon(icons.dock),
      });
    }).pipe(Effect.withSpan("desktop.appIdentity.configureDock")),
  });
}).pipe(Effect.withSpan("desktop.appIdentity.configure"));

export const layer = Layer.effect(DesktopAppIdentity, make);
