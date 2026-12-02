import { assert, describe, it } from "@effect/vitest";
import { AuthorizationError, LiveStreamBufferError } from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import { resubscribeOnTransientFailure } from "./resubscribe.ts";

const dropped = new RpcClientError({
  reason: new Socket.SocketCloseError({ code: 1006 }),
});
const undecodable = new RpcClientError({
  reason: new RpcClientDefect({ message: "Unknown message", cause: null }),
});
const denied = new AuthorizationError({ message: "Not allowed", requiredScope: "read" });

/**
 * The first `failures` opens end with `failure`, each after an item when `itemFirst`; the next
 * emits one item. Returns when each open ran and the exit.
 */
const subscribeAfter = (
  failure: Exit.Exit<never, unknown>,
  { failures = 1, itemFirst = false } = {},
) =>
  Effect.gen(function* () {
    const opens: Array<number> = [];
    const fiber = yield* Stream.unwrap(
      Effect.gen(function* () {
        opens.push(yield* Clock.currentTimeMillis);
        if (opens.length > failures) return Stream.make("item");
        return Stream.concat(
          itemFirst ? Stream.make("item") : Stream.empty,
          Stream.fromEffect(failure),
        );
      }),
    ).pipe(resubscribeOnTransientFailure, Stream.runCollect, Effect.exit, Effect.forkChild);
    yield* TestClock.adjust("2 minutes");
    const exit = yield* Fiber.join(fiber);
    return { opens, exit };
  });

describe("resubscribeOnTransientFailure", () => {
  it.effect.each([
    ["a dropped socket", Exit.fail(dropped)],
    [
      "a full server buffer",
      Exit.fail(new LiveStreamBufferError({ message: "The live event buffer is full." })),
    ],
  ] as const)("resubscribes after %s", ([, first]) =>
    Effect.gen(function* () {
      const { opens, exit } = yield* subscribeAfter(first);
      assert.deepStrictEqual(opens, [0, 250]);
      assert.deepStrictEqual(exit, Exit.succeed(["item"]));
    }),
  );

  it.effect.each([
    ["fail at once", false],
    ["fail after an item", true],
  ] as const)("doubles the delay up to 30 seconds while opens %s", ([, itemFirst]) =>
    Effect.gen(function* () {
      const { opens } = yield* subscribeAfter(Exit.fail(dropped), { failures: 8, itemFirst });
      assert.deepStrictEqual(
        opens.slice(1).map((at, index) => at - opens[index]!),
        [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000],
      );
    }),
  );

  it.effect.each([
    ["a denial", Exit.fail(denied), (cause: Cause.Cause<unknown>) => Cause.hasFails(cause)],
    [
      "undecodable protocol data",
      Exit.fail(undecodable),
      (cause: Cause.Cause<unknown>) => Cause.hasFails(cause),
    ],
    [
      "a defect",
      Exit.die(new Error("boom")),
      (cause: Cause.Cause<unknown>) => Cause.hasDies(cause),
    ],
  ] as const)("ends the view on %s", ([, first, isExpected]) =>
    Effect.gen(function* () {
      const { opens, exit } = yield* subscribeAfter(first);
      assert.strictEqual(opens.length, 1);
      assert.isTrue(Exit.isFailure(exit) && isExpected(exit.cause));
    }),
  );
});
