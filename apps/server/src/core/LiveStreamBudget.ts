// Adapted from T3 Code (MIT): apps/server/src/orchestration-v2/LiveStreamBudget.ts.
import { LiveStreamBufferError } from "@toolspell/contracts";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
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

export interface LiveBuffer<A> {
  /** Never waits for the reader. Past the budget it fails the stream instead of buffering. */
  readonly offer: (value: A) => Effect.Effect<void>;
  readonly stream: Stream.Stream<A, LiveStreamBufferError>;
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
  let retainedItems = 0;
  let retainedBytes = 0;
  let failed = false;

  const overflow = Effect.fn("LiveStreamBudget.overflow")(function* (nextBytes: number) {
    yield* Effect.logWarning("A live stream's buffer is full; ending it", {
      retainedItems,
      retainedBytes,
      nextBytes,
      maxItems,
      maxBytes,
    });
    failed = true;
    retainedItems = 0;
    retainedBytes = 0;
    yield* Queue.clear(queue).pipe(Effect.orDie);
    yield* Queue.fail(
      queue,
      new LiveStreamBufferError({
        message: "The live event buffer is full. Resume from the last received sequence.",
      }),
    );
  });

  const offer = (value: A) =>
    Effect.suspend(() => {
      if (failed) return Effect.void;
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
        if (!failed) {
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

  return { offer, stream } satisfies LiveBuffer<A>;
});
