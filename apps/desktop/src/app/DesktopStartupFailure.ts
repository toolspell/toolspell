// What a person sees when the app cannot start, before or after its log exists.
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { resolveLaunchMode } from "./DesktopLaunchMode.ts";

export const STARTUP_FAILURE_TITLE = "Toolspell could not start";

/** The first error's own message: a tagged error builds it from its attributes. */
export const describeCause = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : "An unexpected error occurred.";
};

/**
 * For a failure while the app's services are built, before any log exists: the foreground gets
 * Electron's error box, the background only the runtime's report on stderr. Yielding to a
 * running instance is no failure.
 */
export const reportBeforeLog = Effect.fn("DesktopStartupFailure.reportBeforeLog")(function* (
  cause: Cause.Cause<unknown>,
  stdinIsTerminal: boolean,
) {
  if (Cause.hasInterruptsOnly(cause)) return;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const isPackaged = yield* electronApp.metadata.pipe(
    Effect.map((metadata) => metadata.isPackaged),
    Effect.orElseSucceed(() => false),
  );
  const launch = resolveLaunchMode({
    argv: yield* HostProcess.Arguments,
    env: yield* HostProcess.Environment,
    interactive: isPackaged || stdinIsTerminal,
  });
  if (launch.mode === "background") return;
  yield* electronDialog.showErrorBox(STARTUP_FAILURE_TITLE, describeCause(cause));
});
