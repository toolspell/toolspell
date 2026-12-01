// Electron reports an uncaught exception in a native dialog. T3 Code has no background mode, so
// this has no T3 counterpart; it follows the shape of the services adapted from it.
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

export class DesktopUncaughtErrors extends Context.Service<
  DesktopUncaughtErrors,
  {
    /** In the background, sends uncaught exceptions to the app's log until the scope closes. */
    readonly reportToLog: Effect.Effect<void, never, Scope.Scope>;
  }
>()("@toolspell/desktop/app/DesktopUncaughtErrors") {}

const { logError } = makeComponentLogger("desktop-app");

/** Before the log exists; stdio errors are ignored, so this cannot fail into another report. */
const writeToStderr = (error: Error) => {
  try {
    process.stderr.write(`Uncaught exception: ${error.stack ?? error.message}\n`);
  } catch {
    // A closed stderr has nowhere left to report to.
  }
};

/** Built before every layer that could start a callback, so no exception reaches Electron's dialog. */
const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const report = yield* Ref.make(Option.none<(error: Error) => void>());
  if (environment.background) {
    const listener = (error: Error) =>
      Option.match(Ref.getUnsafe(report), {
        onNone: () => writeToStderr(error),
        onSome: (toLog) => toLog(error),
      });
    yield* Effect.acquireRelease(
      Effect.sync(() => process.on("uncaughtException", listener)),
      () => Effect.sync(() => process.off("uncaughtException", listener)),
    );
  }
  return DesktopUncaughtErrors.of({
    reportToLog: Effect.gen(function* () {
      // The caller's context carries the app's logger and the run's log annotations.
      const run = Effect.runForkWith(yield* Effect.context<never>());
      yield* Effect.acquireRelease(
        Ref.set(
          report,
          Option.some(
            (error: Error) => void run(logError("Uncaught exception.", {}, Cause.die(error))),
          ),
        ),
        () => Ref.set(report, Option.none()),
      );
    }).pipe(Effect.withSpan("DesktopUncaughtErrors.reportToLog")),
  });
});

export const layer = Layer.effect(DesktopUncaughtErrors, make);
