// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopLifecycle.ts.
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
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
import { stopChildProcessesBeforeExit } from "./DesktopExitChildren.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";

export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    /** The app's quit, signal, activation, and theme listeners, until the scope closes. */
    readonly register: Effect.Effect<void, never, Scope.Scope>;
  }
>()("@toolspell/desktop/app/DesktopLifecycle") {}

const { logInfo, logError, logWarning } = makeComponentLogger("desktop-lifecycle");

// Longer than the server's stop budget (5 s grace, SIGKILL, 1 s wait), so a double Cmd-Q at the
// start of a normal quit cannot cut the server's stop short and orphan it.
const SHUTDOWN_STALL_THRESHOLD = Duration.seconds(10);

interface QuitState {
  phase: "running" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
}

type QuitSource = "before-quit" | "SIGINT" | "SIGTERM";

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
    const context = yield* Effect.context<never>();
    const run = Effect.runForkWith(context);
    const processEvents = yield* HostProcess.Events;
    const quit: QuitState = { phase: "running", waitingSinceNanos: 0n };

    // The app's scope closes while the server stops; a quit then must still wait for it.
    const quitGuard = yield* Scope.make();
    yield* Effect.addFinalizer(() =>
      quit.phase === "waiting" ? Effect.void : Scope.close(quitGuard, Exit.void),
    );
    const onProcess = <Args extends ReadonlyArray<unknown>>(
      event: string,
      listener: (...args: Args) => void,
      options: { readonly prepend?: boolean } = {},
    ) => {
      const untyped = listener as unknown as (...args: Array<unknown>) => void;
      return Effect.acquireRelease(
        Effect.sync(() => {
          if (options.prepend) processEvents.prependListener(event, untyped);
          else processEvents.on(event, untyped);
        }),
        () => Effect.sync(() => processEvents.removeListener(event, untyped)),
      ).pipe(Scope.provide(quitGuard));
    };

    /** Quit waits for the server to stop, so its finalizers run and the home lock is released. */
    const quitAfterShutdown = Effect.fn("DesktopLifecycle.quit")(
      function* (source: QuitSource) {
        yield* Effect.annotateCurrentSpan({ source });
        quit.waitingSinceNanos = yield* Clock.monotonicTimeNanos;
        yield* Ref.set(state.quitting, true);
        yield* source === "before-quit"
          ? logInfo("before-quit received")
          : logInfo("process signal received", { signal: source });
        // Before the windows go, while the main one can still say where it is.
        yield* desktopWindow.flushMainWindowBounds;
        // Closing the windows first makes quitting feel immediate while the server stops.
        yield* electronWindow.destroyAll.pipe(
          Effect.catchCause((cause) =>
            logError("Could not close the windows before quitting.", { cause }),
          ),
        );
        yield* shutdown.request;
        yield* shutdown.awaitComplete;
      },
      Effect.ensuring(
        Effect.suspend(() => {
          quit.phase = "allowed";
          return electronApp.quit;
        }).pipe(Effect.andThen(Scope.close(quitGuard, Exit.void))),
      ),
    );

    // While a quit waits on the shutdown, `quitting` makes activation open nothing. If that
    // shutdown stalls, a repeated quit or signal is the person's only way out short of SIGKILL.
    const exitIfShutdownStalled = Effect.fn("DesktopLifecycle.exitIfShutdownStalled")(function* (
      source: QuitSource,
    ) {
      const pendingMs = Number(
        ((yield* Clock.monotonicTimeNanos) - quit.waitingSinceNanos) / 1_000_000n,
      );
      if (pendingMs < Duration.toMillis(SHUTDOWN_STALL_THRESHOLD)) {
        return yield* logInfo("quit already in progress", { source, pendingMs });
      }
      yield* logError("The shutdown stalled; exiting without it.", { source, pendingMs });
      // Non-zero, so a launcher can tell a quit cut short from a clean one.
      yield* electronApp.exit(1);
    });

    /** Synchronously, so a second quit in the same tick finds the first one waiting. */
    const requestQuit = (source: QuitSource) => {
      if (quit.phase === "waiting") return void run(exitIfShutdownStalled(source));
      quit.phase = "waiting";
      run(quitAfterShutdown(source));
    };

    yield* electronApp
      .on("before-quit", (event: Electron.Event) => {
        if (quit.phase === "allowed") return;
        event.preventDefault();
        requestQuit("before-quit");
      })
      .pipe(Scope.provide(quitGuard));

    // The lifecycle is the only owner of these signals; the program's runner leaves them alone.
    if (environment.platform !== "win32") {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        yield* onProcess(signal, () => {
          if (quit.phase !== "allowed") requestQuit(signal);
        });
      }
    }

    // Electron can exit without before-quit, e.g. when the X11 or Wayland connection drops, or a
    // stalled shutdown is cut short. Prepended, so the line is buffered before the log's own
    // exit flush writes it.
    yield* onProcess(
      "exit",
      (exitCode: number) =>
        Effect.runSyncWith(context)(
          Effect.gen(function* () {
            if (yield* shutdown.isComplete) return;
            yield* logError("Exiting before the shutdown completed.", {
              exitCode,
              quitPhase: quit.phase,
            });
            if (environment.platform !== "linux") return;
            const killed = stopChildProcessesBeforeExit(process.pid);
            if (killed.length > 0) yield* logWarning("Killed child processes.", { pids: killed });
          }),
        ),
      { prepend: true },
    );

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
