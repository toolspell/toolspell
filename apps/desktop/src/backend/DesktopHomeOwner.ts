// Whether another server holds the home this app's server would use. Adapted from T3 Code (MIT):
// apps/desktop/src/backend/DesktopHomeOwner.ts.
import {
  homeStateDir,
  isHomeLockHeld,
  readRunningServer,
  type RunningServer,
} from "@toolspell/shared/runtimeState";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { BACKEND_QUIT_STOP_TIMEOUT } from "./DesktopBackendManager.ts";

// A quitting app's server holds the lock until it exits, which a quick relaunch can outrun.
const HOME_RELEASE_GRACE = Duration.sum(BACKEND_QUIT_STOP_TIMEOUT, Duration.seconds(3));
const HOME_RELEASE_POLL_INTERVAL = Duration.millis(250);

/** Whether the home lock is free, or frees within the grace a stopping server needs. */
export const awaitHomeRelease = Effect.fn("DesktopHomeOwner.awaitHomeRelease")(
  function* () {
    const { serverHome } = yield* DesktopEnvironment.DesktopEnvironment;
    const stateDir = homeStateDir(serverHome);
    while (yield* Effect.sync(() => isHomeLockHeld(stateDir))) {
      yield* Effect.sleep(HOME_RELEASE_POLL_INTERVAL);
    }
    return true;
  },
  Effect.timeoutOrElse({ duration: HOME_RELEASE_GRACE, orElse: () => Effect.succeed(false) }),
);

/** The live server that holds the home, as far as its runtime file tells. */
export const readHomeOwner = Effect.fn("DesktopHomeOwner.readHomeOwner")(function* () {
  const { serverHome } = yield* DesktopEnvironment.DesktopEnvironment;
  return yield* readRunningServer(homeStateDir(serverHome));
});

/** An origin on its scheme's default port has none in its URL. */
const portOf = (origin: string) => {
  try {
    const url = new URL(origin);
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch {
    return origin;
  }
};

export const homeInUseMessage = (home: string, owner: Option.Option<RunningServer>) =>
  Option.match(owner, {
    onNone: () =>
      `Another Toolspell server is using ${home}. Quit it, or the Toolspell app that started it, then open Toolspell again.`,
    onSome: ({ pid, origin, serverVersion }) =>
      `Another Toolspell server${serverVersion === undefined ? "" : ` (version ${serverVersion})`} is using ${home} (PID ${pid}, port ${portOf(origin)}). Quit it, or the Toolspell app that started it, then open Toolspell again.`,
  });
