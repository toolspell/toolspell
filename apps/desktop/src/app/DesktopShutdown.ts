// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopShutdown.ts.
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class DesktopShutdown extends Context.Service<
  DesktopShutdown,
  {
    readonly request: Effect.Effect<void>;
    readonly awaitRequest: Effect.Effect<void>;
    /** Done once every service has released, so the logs are on disk before the app exits. */
    readonly awaitComplete: Effect.Effect<void>;
    /** For a synchronous check, such as in the process's exit event. */
    readonly isComplete: Effect.Effect<boolean>;
  }
>()("@toolspell/desktop/app/DesktopShutdown") {}

const make = Effect.gen(function* () {
  const requested = yield* Deferred.make<void>();
  const completed = yield* Deferred.make<void>();
  // Built before every other service, so this runs after all of them have released.
  yield* Effect.addFinalizer(() => Deferred.succeed(completed, undefined));

  return DesktopShutdown.of({
    request: Deferred.succeed(requested, undefined).pipe(Effect.asVoid),
    awaitRequest: Deferred.await(requested),
    awaitComplete: Deferred.await(completed),
    isComplete: Deferred.isDone(completed),
  });
});

export const layer = Layer.effect(DesktopShutdown, make);
