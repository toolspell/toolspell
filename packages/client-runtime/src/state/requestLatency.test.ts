import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import { makeSlowRequestsAtom, trackRequestLatency } from "./requestLatency.ts";

describe("request latency", () => {
  it.effect.each(["answered", "failed", "interrupted"] as const)(
    "lists a request unanswered after 15 seconds until it is %s",
    (end) =>
      Effect.gen(function* () {
        const registry = AtomRegistry.make();
        const atom = makeSlowRequestsAtom();
        const answer = yield* Deferred.make<string, Error>();
        const request = yield* trackRequestLatency(
          Deferred.await(answer),
          registry,
          atom,
          "commands.dispatch",
        ).pipe(Effect.exit, Effect.forkChild);
        const methods = () => registry.get(atom).map((slow) => slow.method);

        yield* TestClock.adjust("14999 millis");
        assert.deepStrictEqual(methods(), []);
        yield* TestClock.adjust("1 millis");
        assert.deepStrictEqual(methods(), ["commands.dispatch"]);

        if (end === "answered") yield* Deferred.succeed(answer, "done");
        else if (end === "failed") yield* Deferred.fail(answer, new Error("refused"));
        else yield* Fiber.interrupt(request);
        yield* Fiber.await(request);
        assert.deepStrictEqual(methods(), []);
      }),
  );

  it.effect("never lists a request answered in time", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      const atom = makeSlowRequestsAtom();
      yield* trackRequestLatency(Effect.succeed("done"), registry, atom, "auth.listSessions");
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(registry.get(atom), []);
    }),
  );
});
