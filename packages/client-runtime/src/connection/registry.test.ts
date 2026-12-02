import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@toolspell/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { CookieCredential } from "../authorization/credential.ts";
import * as RpcSession from "../rpc/session.ts";
import { PrimaryConnectionRegistration } from "./catalog.ts";
import { PrimaryConnectionTarget } from "./model.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const registration = (id: string, httpBaseUrl = "http://toolspell.test/") =>
  new PrimaryConnectionRegistration({
    target: new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make(id),
      label: "Test server",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      credential: new CookieCredential(),
    }),
  });

/** A registry whose supervisors record each attempt by environment id and never connect. */
const setup = Effect.fn("test.setup")(function* () {
  const attempts = yield* Queue.unbounded<EnvironmentId>();
  const layer = EnvironmentRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          ConnectionResolver.ConnectionResolver,
          ConnectionResolver.ConnectionResolver.of({
            prepare: (entry) =>
              Queue.offer(attempts, entry.target.environmentId).pipe(Effect.andThen(Effect.never)),
            checkHost: () => Effect.succeed("silent"),
          }),
        ),
        Layer.succeed(
          RpcSession.RpcSessionFactory,
          RpcSession.RpcSessionFactory.of({ connect: () => Effect.never }),
        ),
        Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
        ConnectionWakeups.layer({ changes: Stream.never }),
      ),
    ),
  );
  const registry = Context.get(yield* Layer.build(layer), EnvironmentRegistry.EnvironmentRegistry);
  const keys = SubscriptionRef.get(registry.entries).pipe(
    Effect.map((entries) => [...entries.keys()]),
  );
  return { registry, attempts, keys };
});

describe("EnvironmentRegistry", () => {
  it.effect("holds one supervisor per environment, keyed by its id", () =>
    Effect.gen(function* () {
      const { registry, attempts, keys } = yield* setup();
      const first = registration("environment-a");
      yield* registry.reconcilePlatform([first]);
      assert.deepStrictEqual(yield* keys, ["environment-a"]);
      assert.strictEqual(yield* Queue.take(attempts), "environment-a");

      // The same target keeps its supervisor, so no second attempt starts.
      yield* registry.reconcilePlatform([registration("environment-a")]);
      assert.strictEqual(yield* Queue.size(attempts), 0);

      // Another server behind the same endpoint replaces the entry.
      yield* registry.reconcilePlatform([registration("environment-b")]);
      assert.deepStrictEqual(yield* keys, ["environment-b"]);
      assert.strictEqual(yield* Queue.take(attempts), "environment-b");
      const gone = yield* registry.retryNow(first.target.environmentId).pipe(Effect.flip);
      assert.strictEqual(gone._tag, "EnvironmentNotRegisteredError");
    }).pipe(Effect.scoped),
  );

  it.effect("removes an environment and its connection", () =>
    Effect.gen(function* () {
      const { registry, keys } = yield* setup();
      const environmentId = EnvironmentId.make("environment-a");
      yield* registry.reconcilePlatform([registration("environment-a")]);
      yield* registry.remove(environmentId);
      assert.deepStrictEqual(yield* keys, []);
      const failures = yield* Effect.all([
        registry.remove(environmentId).pipe(Effect.flip),
        registry.run(environmentId, Effect.void).pipe(Effect.flip),
        registry.stateChanges(environmentId).pipe(Stream.runDrain, Effect.flip),
      ]);
      assert.deepStrictEqual(
        failures.map((error) => error._tag),
        Array(3).fill("EnvironmentNotRegisteredError"),
      );
    }).pipe(Effect.scoped),
  );
});
