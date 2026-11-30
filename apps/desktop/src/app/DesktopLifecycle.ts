// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopLifecycle.ts.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";

export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    /** The app's quit, activation, and theme listeners, until the scope closes. */
    readonly register: Effect.Effect<void, never, Scope.Scope>;
  }
>()("@toolspell/desktop/app/DesktopLifecycle") {}

const { logInfo, logError, logWarning } = makeComponentLogger("desktop-lifecycle");

interface QuitState {
  phase: "running" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const state = yield* DesktopState.DesktopState;
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;

  const register = Effect.gen(function* () {
    // Electron calls back outside any fiber; this context keeps the run's log annotations.
    const run = Effect.runForkWith(yield* Effect.context<never>());
    const quit: QuitState = { phase: "running", waitingSinceNanos: 0n };

    // The app's scope closes while the server stops; a quit then must still wait for it.
    const quitGuard = yield* Scope.make();
    yield* Effect.addFinalizer(() =>
      quit.phase === "waiting" ? Effect.void : Scope.close(quitGuard, Exit.void),
    );
    /** Quit waits for the server to stop, so its finalizers run and the home lock is released. */
    const quitAfterShutdown = Effect.gen(function* () {
      quit.waitingSinceNanos = yield* Clock.monotonicTimeNanos;
      yield* Ref.set(state.quitting, true);
      yield* logInfo("before-quit received");
      // Closing the windows first makes quitting feel immediate while the server stops.
      yield* electronWindow.destroyAll.pipe(
        Effect.catchCause((cause) =>
          logError("Could not close the windows before quitting.", { cause }),
        ),
      );
      yield* shutdown.request;
      yield* shutdown.awaitComplete;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          quit.phase = "allowed";
          return electronApp.quit;
        }).pipe(Effect.andThen(Scope.close(quitGuard, Exit.void))),
      ),
      Effect.withSpan("DesktopLifecycle.beforeQuit"),
    );

    const quitAlreadyWaiting = Effect.gen(function* () {
      const pendingMs = Number(
        ((yield* Clock.monotonicTimeNanos) - quit.waitingSinceNanos) / 1_000_000n,
      );
      yield* logInfo("quit already in progress", { pendingMs });
    });

    yield* electronApp
      .on("before-quit", (event: Electron.Event) => {
        if (quit.phase === "allowed") return;
        event.preventDefault();
        if (quit.phase === "waiting") return void run(quitAlreadyWaiting);
        // Synchronously, so a second quit in the same tick finds the first one waiting.
        quit.phase = "waiting";
        run(quitAfterShutdown);
      })
      .pipe(Scope.provide(quitGuard));

    // On macOS the app and its server outlive the window; the Dock icon brings one back.
    const activate = Effect.fn("DesktopLifecycle.activate")(
      function* (source: "activate" | "second-instance") {
        yield* Effect.annotateCurrentSpan({ source });
        if (yield* Ref.get(state.quitting)) return;
        yield* desktopWindow.activate;
      },
      Effect.catch((error) => logWarning("Could not open the window.", { error })),
    );
    yield* electronApp.on("activate", () => run(activate("activate")));
    // A second launch of the same profile gives way to this one and asks it for its window.
    yield* electronApp.on("second-instance", () => run(activate("second-instance")));

    yield* electronApp.on("window-all-closed", () =>
      run(
        Effect.gen(function* () {
          if (environment.platform === "darwin" || (yield* Ref.get(state.quitting))) return;
          yield* electronApp.quit;
        }).pipe(Effect.withSpan("DesktopLifecycle.windowAllClosed")),
      ),
    );

    yield* electronTheme.onUpdated(() =>
      run(desktopWindow.syncAppearance.pipe(Effect.withSpan("DesktopLifecycle.themeUpdated"))),
    );
  }).pipe(Effect.withSpan("DesktopLifecycle.register"));

  return DesktopLifecycle.of({ register });
});

export const layer = Layer.effect(DesktopLifecycle, make);
