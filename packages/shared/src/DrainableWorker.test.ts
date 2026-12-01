// Adapted from T3 Code (MIT): packages/shared/src/DrainableWorker.test.ts.
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import { makeDrainableWorker, type DrainableWorker } from "./DrainableWorker.ts";

const captureErrorLogs = () => {
  const loggedErrors: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, cause }) => {
    if (logLevel === "Error") loggedErrors.push(Cause.squash(cause));
  });
  return { loggedErrors, loggerLayer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe("makeDrainableWorker", () => {
  it.effect("logs a failed or defective item and keeps processing later items", () => {
    const { loggedErrors, loggerLayer } = captureErrorLogs();

    return Effect.scoped(
      Effect.gen(function* () {
        const processed: Array<string> = [];
        const workerFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const worker = yield* makeDrainableWorker((item: string) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(workerFiber, yield* Effect.fiber);
            if (item === "fail") return yield* Effect.fail("typed failure");
            if (item === "die") return yield* Effect.die("defect");
            if (item === "interrupt") return yield* Effect.interrupt;
            processed.push(item);
          }),
        );

        yield* worker.enqueue("fail");
        yield* worker.enqueue("die");
        yield* worker.enqueue("interrupt");
        yield* worker.enqueue("ok");

        yield* Effect.raceFirst(worker.drain, Fiber.await(yield* Deferred.await(workerFiber)));

        assert.deepStrictEqual(processed, ["ok"]);
        assert.deepStrictEqual(loggedErrors, ["typed failure", "defect"]);
      }),
    ).pipe(Effect.provide(loggerLayer));
  });

  it.effect("stops quietly when its scope closes during an item", () => {
    const { loggedErrors, loggerLayer } = captureErrorLogs();

    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const processed: Array<string> = [];
      const workerFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const worker = yield* makeDrainableWorker((item: string) =>
        Effect.gen(function* () {
          processed.push(item);
          yield* Deferred.succeed(workerFiber, yield* Effect.fiber);
          return yield* Effect.never;
        }),
      ).pipe(Scope.provide(scope));

      yield* worker.enqueue("block");
      yield* worker.enqueue("later");
      const fiber = yield* Deferred.await(workerFiber);
      yield* Scope.close(scope, Exit.void);

      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)));
      assert.deepStrictEqual(processed, ["block"]);
      assert.deepStrictEqual(loggedErrors, []);

      assert.isFalse(yield* worker.enqueue("after close"));
      const drained = yield* Effect.forkChild(worker.drain, { startImmediately: true });
      assert.deepStrictEqual(drained.pollUnsafe(), Exit.void);
      assert.deepStrictEqual(processed, ["block"]);
    }).pipe(Effect.provide(loggerLayer));
  });

  it.effect("waits for work enqueued during active processing before draining", () =>
    Effect.gen(function* () {
      const processed: Array<string> = [];
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const secondStarted = yield* Deferred.make<void>();
      const releaseSecond = yield* Deferred.make<void>();

      const worker = yield* makeDrainableWorker((item: string) =>
        Effect.gen(function* () {
          if (item === "first") {
            yield* Deferred.succeed(firstStarted, undefined);
            yield* Deferred.await(releaseFirst);
          }
          if (item === "second") {
            yield* Deferred.succeed(secondStarted, undefined);
            yield* Deferred.await(releaseSecond);
          }
          processed.push(item);
        }),
      );

      yield* worker.enqueue("first");
      yield* Deferred.await(firstStarted);

      const drained = yield* Deferred.make<void>();
      yield* Effect.forkChild(
        worker.drain.pipe(Effect.andThen(Deferred.succeed(drained, undefined))),
      );

      yield* worker.enqueue("second");
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Deferred.await(secondStarted);

      assert.isFalse(yield* Deferred.isDone(drained));

      yield* Deferred.succeed(releaseSecond, undefined);
      yield* Deferred.await(drained);

      assert.deepStrictEqual(processed, ["first", "second"]);
    }),
  );

  it.effect("processes each item in its own trace, not the creating span's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const traceIds: Array<string> = [];
        const span = yield* Effect.makeSpan("owner");
        const worker = yield* makeDrainableWorker((_: number) =>
          Effect.currentSpan.pipe(
            Effect.flatMap((current) => Effect.sync(() => traceIds.push(current.traceId))),
            Effect.withSpan("item"),
            Effect.orDie,
          ),
        ).pipe(Effect.withParentSpan(span));

        yield* worker.enqueue(1);
        yield* worker.enqueue(2);
        yield* worker.drain;

        assert.strictEqual(traceIds.length, 2);
        assert.notInclude(traceIds, span.traceId);
        assert.notStrictEqual(traceIds[0], traceIds[1]);
      }),
    ),
  );

  it.effect("runs up to `concurrency` items at once", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const release = yield* Deferred.make<void>();
      const worker = yield* makeDrainableWorker(
        (item: string) => Queue.offer(started, item).pipe(Effect.andThen(Deferred.await(release))),
        { concurrency: 2 },
      );

      yield* worker.enqueue("a");
      yield* worker.enqueue("b");
      yield* worker.enqueue("c");
      // Two items hold both slots at once; the third waits for one of them.
      assert.deepStrictEqual(new Set(yield* Queue.takeN(started, 2)), new Set(["a", "b"]));
      assert.strictEqual(yield* Queue.size(started), 0);

      yield* Deferred.succeed(release, undefined);
      yield* worker.drain;
      assert.strictEqual(yield* Queue.take(started), "c");
    }),
  );

  it.effect("waits for tracked work an item started, after the item ended", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const fibers = yield* Queue.unbounded<Fiber.Fiber<void>>();
      const worker: DrainableWorker<string> = yield* makeDrainableWorker((_: string) =>
        Effect.gen(function* () {
          // Detached, so it outlives the item, as a fiber in a longer-lived scope would.
          const fiber = yield* worker
            .track(Deferred.await(release))
            .pipe(Effect.forkDetach({ startImmediately: true }));
          yield* Queue.offer(fibers, fiber);
        }),
      );

      yield* worker.enqueue("start");
      const tracked = yield* Queue.take(fibers);
      const drained = yield* Effect.forkChild(worker.drain, { startImmediately: true });
      assert.isUndefined(drained.pollUnsafe());

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drained);
      assert.deepStrictEqual(tracked.pollUnsafe(), Exit.void);
    }),
  );
});
