import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { makeLiveBuffer } from "./LiveStreamBudget.ts";

interface Item {
  readonly name: string;
}

const charged = () => true;

describe("live buffer budget", () => {
  it.effect("a delivery closed before its next pull releases what it held", () =>
    Effect.gen(function* () {
      const buffer = yield* makeLiveBuffer<Item>({ maxItems: 1 });
      yield* Stream.runDrain(
        buffer
          .deliver(
            Stream.make({ name: "first" }).pipe(Stream.concat(Stream.make({ name: "second" }))),
            {
              charged,
            },
          )
          .pipe(Stream.take(1)),
      );

      yield* buffer.offer({ name: "live" });
      const pull = yield* Stream.toPull(buffer.stream);
      assert.deepStrictEqual(yield* pull, [{ name: "live" }]);
    }).pipe(Effect.scoped),
  );
});
