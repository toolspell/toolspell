// Adapted from T3 Code (MIT): apps/server/src/orchestration-v2/LiveStreamBudget.ts.
import { LiveStreamBufferError } from "@toolspell/contracts";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export const LIVE_STREAM_MAX_ITEMS = 1_000;
const LIVE_STREAM_MAX_BYTES = 8 * 1024 * 1024;

export interface LiveStreamLimits {
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

// Immutable values are shared across subscribers; cache sizes without retaining the values.
const serializedSizes = new WeakMap<object, number>();

const serializedSize = (value: object) => {
  const cached = serializedSizes.get(value);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(value));
  serializedSizes.set(value, bytes);
  return bytes;
};

interface Retained<A> {
  readonly value: A;
  readonly bytes: number;
}

export interface LiveFeed<A> {
  readonly stream: Stream.Stream<A, LiveStreamBufferError>;
  /**
   * Delivers `source`, such as a catch-up sent before `stream`, under the same budget, as T3 Code's
   * `deliver` does. Each `charged` item counts from its pull until the next one. Once the buffer
   * overflows, a pull fails at once, even with items read ahead, and the source's scope closes
   * without waiting for the reader, so its read-ahead stops and releases what it holds.
   */
  readonly deliver: <B extends object, E>(
    source: Stream.Stream<B, E>,
    options: { readonly charged: (item: B) => boolean },
  ) => Stream.Stream<B, E | LiveStreamBufferError>;
}

export interface LiveBuffer<A> extends LiveFeed<A> {
  /** Never waits for the reader. Past the budget it fails the stream instead of buffering. */
  readonly offer: (value: A) => Effect.Effect<void>;
}

/**
 * A live feed for one reader that may stall. An item counts against the budget from `offer` (or
 * its delivery) until the reader pulls the batch after the one that carried it: the RPC server
 * pulls only once the client acknowledged the last batch. Past the budget the stream fails with
 * `LiveStreamBufferError` and drops what it held, and the client resumes from its cursor.
 */
export const makeLiveBuffer = Effect.fn("LiveStreamBudget.makeLiveBuffer")(function* <
  A extends object,
>(limits: LiveStreamLimits = {}) {
  const maxItems = limits.maxItems ?? LIVE_STREAM_MAX_ITEMS;
  const maxBytes = limits.maxBytes ?? LIVE_STREAM_MAX_BYTES;
  const queue = yield* Queue.unbounded<Retained<A>, LiveStreamBufferError | Cause.Done>();
  const failed = yield* Deferred.make<never, LiveStreamBufferError>();
  let retainedItems = 0;
  let retainedBytes = 0;
  // Set before anything yields, so one overflow owns the cleanup, however many callers race to it.
  let overflowed = false;

  const overflow = Effect.fn("LiveStreamBudget.overflow")(function* (nextBytes: number) {
    if (overflowed) return;
    overflowed = true;
    const held = { retainedItems, retainedBytes };
    retainedItems = 0;
    retainedBytes = 0;
    yield* Effect.logWarning("A live stream's buffer is full; ending it", {
      ...held,
      nextBytes,
      maxItems,
      maxBytes,
    });
    const error = new LiveStreamBufferError({
      message: "The live event buffer is full. Resume from the last received sequence.",
    });
    yield* Deferred.fail(failed, error);
    yield* Queue.clear(queue).pipe(Effect.orDie);
    yield* Queue.fail(queue, error);
  });

  /** Counts one item; false when it does not fit. */
  const retain = (bytes: number) => {
    if (retainedItems + 1 > maxItems || retainedBytes + bytes > maxBytes) return false;
    retainedItems += 1;
    retainedBytes += bytes;
    return true;
  };

  /** Overflow reset the counters, so nothing delivered before it is released again. */
  const release = (bytes: ReadonlyArray<number>) => {
    if (overflowed) return;
    for (const size of bytes) {
      retainedItems -= 1;
      retainedBytes -= size;
    }
  };

  const offer = (value: A) =>
    Effect.suspend(() => {
      if (overflowed) return Effect.void;
      const bytes = serializedSize(value);
      if (!retain(bytes)) return overflow(bytes);
      return Queue.offer(queue, { value, bytes }).pipe(Effect.asVoid);
    });

  const stream = Stream.fromPull(
    Effect.sync(() => {
      let inFlight: ReadonlyArray<Retained<A>> = [];
      return Effect.suspend(() => {
        release(Arr.map(inFlight, (item) => item.bytes));
        inFlight = [];
        return Queue.takeAll(queue);
      }).pipe(
        Effect.map((batch) => {
          inFlight = batch;
          return Arr.map(batch, (item) => item.value);
        }),
      );
    }),
  );

  const deliver = <B extends object, E>(
    source: Stream.Stream<B, E>,
    options: { readonly charged: (item: B) => boolean },
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sourceScope = yield* Scope.fork(yield* Effect.scope);
        const pull = yield* Stream.toPull(source).pipe(Scope.provide(sourceScope));
        yield* Deferred.await(failed).pipe(
          Effect.catch((error) => Scope.close(sourceScope, Exit.fail(error))),
          Effect.forkScoped,
        );
        let inFlight: Array<number> = [];
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            release(inFlight);
            inFlight = [];
          }),
        );
        const charge = (chunk: Arr.NonEmptyReadonlyArray<B>) =>
          Effect.suspend(() => {
            if (overflowed) return Deferred.await(failed);
            for (const item of chunk) {
              if (!options.charged(item)) continue;
              const bytes = serializedSize(item);
              // Alone past the whole budget, it could never go out charged, and every resume that
              // reaches it would fail again.
              if (bytes > maxBytes) continue;
              if (!retain(bytes)) return Effect.andThen(overflow(bytes), Deferred.await(failed));
              inFlight.push(bytes);
            }
            return Effect.succeed(chunk);
          });
        return Stream.fromPull(
          Effect.succeed(
            Effect.suspend(() => {
              release(inFlight);
              inFlight = [];
              // `raceFirst` starts `failed` first, so a failure that already happened always wins.
              return Effect.raceFirst(Deferred.await(failed), pull);
            }).pipe(Effect.flatMap(charge)),
          ),
        );
      }),
    );

  return { offer, stream, deliver } satisfies LiveBuffer<A>;
});
