// Adapted from T3 Code (MIT): packages/shared/src/DrainableWorker.ts.
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface DrainableWorker<A> {
  /** False once the worker's scope has closed. */
  readonly enqueue: (item: A) => Effect.Effect<boolean>;
  /** Resolves once no item is queued or in progress and no tracked work runs. */
  readonly drain: Effect.Effect<void>;
  /**
   * Counts `effect` as outstanding while it runs, so `drain` waits for it too. For work an item
   * starts that outlives the item, such as a forked fiber: fork it so it starts at once, or the
   * item can end before the fiber counts.
   */
  readonly track: <B, E, R>(effect: Effect.Effect<B, E, R>) => Effect.Effect<B, E, R>;
}

/**
 * Processes up to `concurrency` items at a time (default 1, in order). A finalizer shuts down the
 * queue and drops queued items, so `drain` resolves after the scope closes instead of waiting on
 * them. An item that fails or dies is logged and skipped; the worker keeps processing later items
 * and `drain` still resolves.
 */
export const makeDrainableWorker = Effect.fn("DrainableWorker.makeDrainableWorker")(function* <
  A,
  E,
  R,
>(
  process: (item: A) => Effect.Effect<void, E, R>,
  options: { readonly concurrency?: number } = {},
): Effect.fn.Return<DrainableWorker<A>, never, Scope.Scope | R> {
  const outstanding = yield* TxRef.make(0);
  const decrement = TxRef.update(outstanding, (n) => n - 1).pipe(Effect.tx);
  const queue = yield* Effect.acquireRelease(TxQueue.unbounded<A>(), (queue) =>
    // Uncount only the dropped items: an item still running uncounts itself,
    // even when a parallel scope closes it after this finalizer.
    TxQueue.clear(queue).pipe(
      Effect.flatMap((dropped) => TxRef.update(outstanding, (n) => n - dropped.length)),
      Effect.andThen(TxQueue.shutdown(queue)),
      Effect.tx,
    ),
  );

  const loop = TxQueue.take(queue).pipe(
    Effect.flatMap((a) =>
      // `suspend` turns a `process` that throws while building its effect
      // into this item's defect instead of the loop's.
      Effect.suspend(() => process(a)).pipe(
        // The worker outlives the span it was made under; each item starts its own trace.
        Effect.updateContext(
          (context: Context.Context<R>) =>
            Context.omit(Tracer.ParentSpan)(context) as Context.Context<R>,
        ),
        // Only the item's own failure, defect, or interruption lands here and
        // the loop continues; interrupting the worker fiber still stops it.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("DrainableWorker item failed", cause),
        ),
        Effect.ensuring(decrement),
      ),
    ),
    Effect.forever,
  );
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  for (let index = 0; index < concurrency; index++) yield* Effect.forkScoped(loop);

  const drain: DrainableWorker<A>["drain"] = TxRef.get(outstanding).pipe(
    Effect.flatMap((n) => (n > 0 ? Effect.txRetry : Effect.void)),
    Effect.tx,
  );

  const enqueue = (element: A): Effect.Effect<boolean> =>
    TxQueue.offer(queue, element).pipe(
      Effect.tap((offered) => (offered ? TxRef.update(outstanding, (n) => n + 1) : Effect.void)),
      Effect.tx,
    );

  const track: DrainableWorker<A>["track"] = (effect) =>
    Effect.acquireUseRelease(
      TxRef.update(outstanding, (n) => n + 1).pipe(Effect.tx),
      () => effect,
      () => decrement,
    );

  return { enqueue, drain, track } satisfies DrainableWorker<A>;
});
