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
  /** Fails with the stream's error once the buffer overflows; never succeeds. */
  readonly failed: Effect.Effect<never, LiveStreamBufferError>;
}

export interface LiveBuffer<A> extends LiveFeed<A> {
  /** Never waits for the reader. Past the budget it fails the stream instead of buffering. */
  readonly offer: (value: A) => Effect.Effect<void>;
}

/**
 * A live feed for one reader that may stall. An item counts against the budget from `offer` until
 * the reader pulls the batch after the one that carried it: the RPC server pulls only once the
 * client acknowledged the last batch. Past the budget the stream fails with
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

  const overflow = Effect.fn("LiveStreamBudget.overflow")(function* (nextBytes: number) {
    yield* Effect.logWarning("A live stream's buffer is full; ending it", {
      retainedItems,
      retainedBytes,
      nextBytes,
      maxItems,
      maxBytes,
    });
    retainedItems = 0;
    retainedBytes = 0;
    const error = new LiveStreamBufferError({
      message: "The live event buffer is full. Resume from the last received sequence.",
    });
    yield* Deferred.fail(failed, error);
    yield* Queue.clear(queue).pipe(Effect.orDie);
    yield* Queue.fail(queue, error);
  });

  const offer = (value: A) =>
    Effect.suspend(() => {
      if (Deferred.isDoneUnsafe(failed)) return Effect.void;
      const bytes = serializedSize(value);
      if (retainedItems + 1 > maxItems || retainedBytes + bytes > maxBytes) return overflow(bytes);
      retainedItems += 1;
      retainedBytes += bytes;
      return Queue.offer(queue, { value, bytes }).pipe(Effect.asVoid);
    });

  const stream = Stream.fromPull(
    Effect.sync(() => {
      let inFlight: ReadonlyArray<Retained<A>> = [];
      return Effect.suspend(() => {
        if (!Deferred.isDoneUnsafe(failed)) {
          for (const item of inFlight) {
            retainedItems -= 1;
            retainedBytes -= item.bytes;
          }
        }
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

  return { offer, stream, failed: Deferred.await(failed) } satisfies LiveBuffer<A>;
});

/**
 * Ends `source` as soon as `failed` fails, as T3 Code's `deliver` does: a pull fails with the
 * error at once, even with items read ahead, and the source's scope closes without waiting for
 * the reader, so its read-ahead stops and releases what it holds.
 */
export const endWhenFailed = <A, E>(
  source: Stream.Stream<A, E>,
  failed: Effect.Effect<never, LiveStreamBufferError>,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const sourceScope = yield* Scope.fork(yield* Effect.scope);
      const pull = yield* Stream.toPull(source).pipe(Scope.provide(sourceScope));
      yield* failed.pipe(
        Effect.catch((error) => Scope.close(sourceScope, Exit.fail(error))),
        Effect.forkScoped,
      );
      // `raceFirst` starts `failed` first, so a failure that already happened always wins.
      return Stream.fromPull(Effect.succeed(Effect.raceFirst(failed, pull)));
    }),
  );
