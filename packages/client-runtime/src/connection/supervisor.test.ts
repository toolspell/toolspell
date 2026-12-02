import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PROTOCOL_VERSION } from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { CookieCredential } from "../authorization/credential.ts";
import type { RpcProtocolClient } from "../rpc/protocol.ts";
import * as RpcSession from "../rpc/session.ts";
import * as Connectivity from "./connectivity.ts";
import {
  ConnectionTransientError,
  ConnectionUnpairedError,
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("environment-test");
const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Test server",
  httpBaseUrl: "http://toolspell.test/",
  wsBaseUrl: "ws://toolspell.test/",
  credential: new CookieCredential(),
});
const prepared: PreparedConnection = {
  environmentId,
  httpBaseUrl: target.httpBaseUrl,
  socketUrl: `ws://toolspell.test/ws?protocol=${PROTOCOL_VERSION}&frameParts=1`,
  scopes: ["read"],
  pairable: true,
  serverVersion: "0.0.0-test",
  target,
};
const unavailable = new ConnectionTransientError({ environmentId, reason: "endpoint-unavailable" });

/** One socket the test controls: it closes when told, and each probe waits for an answer. */
interface FakeSession {
  readonly close: Effect.Effect<void>;
  readonly probes: Queue.Queue<Deferred.Deferred<void, ConnectionTransientError>>;
}

/**
 * A supervisor whose attempts and sessions the test answers: each `prepare` waits on a deferred
 * the test completes, `random` fixes the jitter, and wakeups and network reports come from queues.
 */
const setup = Effect.fn("test.setup")(function* (random: number, httpBaseUrl = target.httpBaseUrl) {
  const attempts =
    yield* Queue.unbounded<Deferred.Deferred<PreparedConnection, ConnectionAttemptError>>();
  const sessions = yield* Queue.unbounded<FakeSession>();
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const networkStatus = yield* Ref.make<NetworkStatus>("online");
  const networkReports = yield* Queue.unbounded<NetworkStatus>();
  const layer = Layer.mergeAll(
    Layer.succeed(
      ConnectionResolver.ConnectionResolver,
      ConnectionResolver.ConnectionResolver.of({
        prepare: () =>
          Effect.gen(function* () {
            const answer = yield* Deferred.make<PreparedConnection, ConnectionAttemptError>();
            yield* Queue.offer(attempts, answer);
            return yield* Deferred.await(answer);
          }),
      }),
    ),
    Layer.succeed(
      RpcSession.RpcSessionFactory,
      RpcSession.RpcSessionFactory.of({
        connect: () =>
          Effect.gen(function* () {
            const closed = yield* Deferred.make<never, ConnectionTransientError>();
            const probes =
              yield* Queue.unbounded<Deferred.Deferred<void, ConnectionTransientError>>();
            yield* Queue.offer(sessions, {
              close: Deferred.fail(
                closed,
                new ConnectionTransientError({ environmentId, reason: "transport" }),
              ).pipe(Effect.asVoid),
              probes,
            });
            const probe = Effect.gen(function* () {
              const answer = yield* Deferred.make<void, ConnectionTransientError>();
              yield* Queue.offer(probes, answer);
              return yield* Deferred.await(answer);
            });
            return {
              // Never called: these tests exercise the supervisor, not RPC.
              client: undefined as unknown as RpcProtocolClient,
              ready: Effect.void,
              probe,
              closed: Deferred.await(closed),
            } satisfies RpcSession.RpcSession;
          }),
      }),
    ),
    ConnectionWakeups.layer({ changes: Stream.fromQueue(wakeups) }),
    Connectivity.layer({
      status: Ref.get(networkStatus),
      changes: Stream.fromQueue(networkReports),
    }),
  );
  const supervisor = yield* EnvironmentSupervisor.make({
    target: new PrimaryConnectionTarget({ ...target, httpBaseUrl }),
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: () => random,
      nextIntUnsafe: () => 0,
    }),
  );
  const awaitState = (predicate: (state: SupervisorConnectionState) => boolean) =>
    SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  /** Answers the next attempt and waits until the supervisor reacts to the answer. */
  const answer = Effect.fn("test.answer")(function* (
    result: { readonly prepared: PreparedConnection } | ConnectionAttemptError,
  ) {
    const attempt = yield* Queue.take(attempts);
    if ("prepared" in result) {
      yield* Deferred.succeed(attempt, result.prepared);
      const session = yield* Queue.take(sessions);
      yield* awaitState((state) => state.phase === "connected");
      return Option.some(session);
    }
    yield* Deferred.fail(attempt, result);
    yield* awaitState((state) => state.phase === "backoff" || state.phase === "blocked");
    return Option.none<FakeSession>();
  });
  const delay = Effect.gen(function* () {
    const state = yield* SubscriptionRef.get(supervisor.state);
    return (state.retryAt ?? 0) - (yield* Clock.currentTimeMillis);
  });
  /** The device reports its network, as a browser's `online` and `offline` events do. */
  const report = (network: NetworkStatus) =>
    Ref.set(networkStatus, network).pipe(Effect.andThen(Queue.offer(networkReports, network)));
  return { supervisor, attempts, wakeups, awaitState, answer, delay, report };
});

describe("EnvironmentSupervisor", () => {
  it.effect.each([
    { random: 0.5, delays: [1500, 3000, 6000, 12000] },
    { random: 0, delays: [1000, 2000, 4000, 8000] },
  ])("retries failed attempts with capped exponential backoff and jitter ($random)", (row) =>
    Effect.gen(function* () {
      const test = yield* setup(row.random);
      const delays: Array<number> = [];
      for (const _ of row.delays) {
        yield* test.answer(unavailable);
        const delay = yield* test.delay;
        delays.push(delay);
        yield* TestClock.adjust(delay - 1);
        assert.strictEqual(yield* Queue.size(test.attempts), 0);
        yield* TestClock.adjust(1);
      }
      assert.deepStrictEqual(delays, row.delays);
      const state = yield* SubscriptionRef.get(test.supervisor.state);
      assert.strictEqual(state.attempt, row.delays.length + 1);
      assert.strictEqual(state.lastFailure, unavailable);
    }).pipe(Effect.scoped),
  );

  it.effect("fails an attempt that hangs, and backs off", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5);
      yield* Queue.take(test.attempts);
      yield* TestClock.adjust("15 seconds");
      const state = yield* test.awaitState((current) => current.phase === "backoff");
      assert.strictEqual(
        state.lastFailure?._tag === "ConnectionTransientError" && state.lastFailure.reason,
        "timeout",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("replaces a lost session almost at once, then climbs the ladder", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5);
      const session = Option.getOrThrow(yield* test.answer({ prepared }));
      assert.isTrue(Option.isSome(yield* SubscriptionRef.get(test.supervisor.session)));

      yield* session.close;
      const lost = yield* test.awaitState((state) => state.phase === "backoff");
      assert.strictEqual(lost.lastFailure, null);
      assert.isTrue(Option.isNone(yield* SubscriptionRef.get(test.supervisor.session)));
      assert.strictEqual(yield* test.delay, 188);

      yield* TestClock.adjust(188);
      yield* test.answer(unavailable);
      assert.strictEqual(yield* test.delay, 3000);
      yield* TestClock.adjust(3000);
      yield* test.answer({ prepared });
      assert.strictEqual((yield* SubscriptionRef.get(test.supervisor.state)).generation, 2);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["a retry", "a wakeup"] as const)(
    "waits for a signal while blocked, and %s starts over without the old failure",
    (signal) =>
      Effect.gen(function* () {
        const test = yield* setup(0.5);
        yield* test.answer(unavailable);
        yield* TestClock.adjust(yield* test.delay);
        const unpaired = new ConnectionUnpairedError({ environmentId, pairable: true });
        yield* test.answer(unpaired);
        const blocked = yield* SubscriptionRef.get(test.supervisor.state);
        assert.deepStrictEqual([blocked.phase, blocked.lastFailure], ["blocked", unpaired]);

        yield* TestClock.adjust("1 hour");
        assert.strictEqual(yield* Queue.size(test.attempts), 0);

        if (signal === "a retry") yield* test.supervisor.retryNow;
        else yield* Queue.offer(test.wakeups, "application-active");
        const retried = yield* test.awaitState((state) => state.phase === "connecting");
        // A failure left here would show the pairing screen as an unreachable server.
        assert.deepStrictEqual([retried.attempt, retried.lastFailure], [1, null]);
        yield* test.answer(unavailable);
        assert.strictEqual(yield* test.delay, 1500);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "probes a live session on a wakeup, and replaces it when the probe goes unanswered",
    () =>
      Effect.gen(function* () {
        const test = yield* setup(0.5);
        const session = Option.getOrThrow(yield* test.answer({ prepared }));

        yield* Queue.offer(test.wakeups, "application-active");
        yield* Deferred.succeed(yield* Queue.take(session.probes), undefined);
        yield* test.supervisor.retryNow;
        yield* Deferred.succeed(yield* Queue.take(session.probes), undefined);
        const healthy = yield* SubscriptionRef.get(test.supervisor.state);
        assert.deepStrictEqual([healthy.phase, healthy.generation], ["connected", 1]);

        yield* Queue.offer(test.wakeups, "network-changed");
        yield* Queue.take(session.probes);
        yield* TestClock.adjust("15 seconds");
        // No backoff: the next attempt starts without the clock moving.
        yield* test.answer({ prepared });
        assert.strictEqual((yield* SubscriptionRef.get(test.supervisor.state)).generation, 2);
      }).pipe(Effect.scoped),
  );
  it.effect.each([
    { signal: "the app coming back into view", delay: 1500 },
    { signal: "a network report", delay: 24000 },
  ] as const)("ends a backoff wait on $signal, retrying after $delay next", (row) =>
    Effect.gen(function* () {
      const test = yield* setup(0.5);
      for (const _ of [1, 2, 3]) {
        yield* test.answer(unavailable);
        yield* TestClock.adjust(yield* test.delay);
      }
      yield* test.answer(unavailable);
      assert.strictEqual(yield* test.delay, 12000);

      if (row.signal === "a network report") yield* test.report("offline");
      else yield* Queue.offer(test.wakeups, "application-active");
      // Only the app coming back starts the ladder over; a network report alone is a hint.
      yield* test.answer(unavailable);
      assert.strictEqual(yield* test.delay, row.delay);
    }).pipe(Effect.scoped),
  );

  it.effect("restarts a stalled attempt once the network is back after an offline report", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5);
      const stalled = yield* Queue.take(test.attempts);
      yield* test.report("offline");
      yield* test.report("online");
      const restarted = yield* Queue.take(test.attempts);
      assert.notStrictEqual(restarted, stalled);
      yield* Deferred.succeed(restarted, prepared);
      yield* test.awaitState((state) => state.phase === "connected");
    }).pipe(Effect.scoped),
  );

  it.effect("forgives one missed probe after the app comes back, and replaces on the second", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5);
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "application-active");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.succeed(yield* Queue.take(session.probes), undefined);
      assert.strictEqual((yield* SubscriptionRef.get(test.supervisor.state)).phase, "connected");

      yield* Queue.offer(test.wakeups, "application-active");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust("15 seconds");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust("15 seconds");
      yield* test.answer({ prepared });
      assert.strictEqual((yield* SubscriptionRef.get(test.supervisor.state)).generation, 2);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { signal: "network-changed", host: "http://127.0.0.1:3883/", timeout: 3000 },
    { signal: "network-changed", host: "http://192.168.1.20:3883/", timeout: 3000 },
    { signal: "network-changed", host: "http://100.101.102.103:3883/", timeout: 15000 },
    { signal: "network-changed", host: "https://toolspell.example.com/", timeout: 15000 },
    { signal: "offline", host: "https://toolspell.example.com/", timeout: 3000 },
  ] as const)("probes a live session at $host on $signal within $timeout ms", (row) =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, row.host);
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      if (row.signal === "offline") yield* test.report("offline");
      else yield* Queue.offer(test.wakeups, row.signal);
      yield* Queue.take(session.probes);
      yield* TestClock.adjust(row.timeout - 1);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual((yield* SubscriptionRef.get(test.supervisor.state)).generation, 2);
    }).pipe(Effect.scoped),
  );
});
