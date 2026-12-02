import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PROTOCOL_VERSION } from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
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
// TestClock moves monotonic time only forward, so only a jump back separates it from wall time.
const setWallClockBack = Clock.currentTimeMillis.pipe(
  Effect.flatMap((now) => TestClock.setTime(now - 3_600_000)),
);

/**
 * One socket the test controls: it closes when told, each probe waits for an answer, and the test
 * sets how many frames came in, how many of them were data, and whether a request still waits.
 */
interface FakeSession {
  readonly close: Effect.Effect<void>;
  readonly probes: Queue.Queue<Deferred.Deferred<void, ConnectionTransientError>>;
  readonly frames: Ref.Ref<number>;
  readonly dataFrames: Ref.Ref<number>;
  readonly awaitingReply: Ref.Ref<boolean>;
}

type HostCheck = "answered" | "silent";
const hostAnswers = () => Effect.succeed<HostCheck>("answered");
const LAN = "http://192.168.1.20:3883/";
const TAILNET = "http://100.101.102.103:3883/";

/**
 * Delivers a wakeup from a fiber the clock wakes after `delay`, so the clock waits until the
 * supervisor took it. A wakeup offered directly can land after the clock moved on.
 */
const wakeAfter = (
  wakeups: Queue.Queue<ConnectionWakeups.ConnectionWakeup>,
  delay: Duration.Input,
  reason: ConnectionWakeups.ConnectionWakeup,
) => Effect.sleep(delay).pipe(Effect.andThen(Queue.offer(wakeups, reason)), Effect.forkScoped);

/** One frame arrives, as the real session counts it: any frame ends the wait for a reply. */
const receive = (session: FakeSession, frame: "data" | "pong" = "data") =>
  Effect.all(
    [
      Ref.update(session.frames, (frames) => frames + 1),
      frame === "data" ? Ref.update(session.dataFrames, (frames) => frames + 1) : Effect.void,
      Ref.set(session.awaitingReply, false),
    ],
    { discard: true },
  );

/** `count` frames arrive, one every `every`, from a fiber the clock wakes. */
const receiveEvery = (
  session: FakeSession,
  every: Duration.Input,
  count: number,
  frame: "data" | "pong" = "data",
) =>
  Effect.sleep(every).pipe(
    Effect.andThen(receive(session, frame)),
    Effect.repeat({ times: count - 1 }),
    Effect.forkScoped,
  );

/** Answers a probe as a server does: the reply is a data frame. */
const reply = (session: FakeSession, probe: Deferred.Deferred<void, ConnectionTransientError>) =>
  receive(session).pipe(Effect.andThen(Deferred.succeed(probe, undefined)));

/**
 * A supervisor whose attempts and sessions the test answers: each `prepare` waits on a deferred
 * the test completes, `random` fixes the jitter, and wakeups and network reports come from queues.
 * `checkHost` answers the nth host check (from 1); by default the host stays silent.
 */
const setup = Effect.fn("test.setup")(function* (
  random: number,
  options: {
    readonly httpBaseUrl?: string;
    readonly checkHost?: (check: number) => Effect.Effect<HostCheck>;
  } = {},
) {
  const attempts =
    yield* Queue.unbounded<Deferred.Deferred<PreparedConnection, ConnectionAttemptError>>();
  const sessions = yield* Queue.unbounded<FakeSession>();
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const networkStatus = yield* Ref.make<NetworkStatus>("online");
  const networkReports = yield* Queue.unbounded<NetworkStatus>();
  const hostChecks = yield* Ref.make(0);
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
        checkHost: () =>
          Ref.updateAndGet(hostChecks, (count) => count + 1).pipe(
            Effect.flatMap(
              (check) => options.checkHost?.(check) ?? Effect.succeed<HostCheck>("silent"),
            ),
          ),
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
            const frames = yield* Ref.make(0);
            const dataFrames = yield* Ref.make(0);
            const awaitingReply = yield* Ref.make(false);
            yield* Queue.offer(sessions, {
              close: Deferred.fail(
                closed,
                new ConnectionTransientError({ environmentId, reason: "transport" }),
              ).pipe(Effect.asVoid),
              probes,
              frames,
              dataFrames,
              awaitingReply,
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
              inboundFrames: Ref.get(frames),
              inboundDataFrames: Ref.get(dataFrames),
              awaitingReply: Ref.get(awaitingReply),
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
    target: new PrimaryConnectionTarget({
      ...target,
      httpBaseUrl: options.httpBaseUrl ?? target.httpBaseUrl,
    }),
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
  const generation = SubscriptionRef.get(supervisor.state).pipe(
    Effect.map((state) => state.generation),
  );
  return {
    supervisor,
    attempts,
    wakeups,
    hostChecks,
    awaitState,
    answer,
    delay,
    report,
    generation,
  };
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

  it.effect.each([
    { upFor: "29 seconds", wallClockSetBack: false, delay: 6000 },
    { upFor: "30 seconds", wallClockSetBack: false, delay: 188 },
    { upFor: "30 seconds", wallClockSetBack: true, delay: 188 },
  ] as const)(
    "starts the ladder over after a session up $upFor (wall clock set back: $wallClockSetBack)",
    (row) =>
      Effect.gen(function* () {
        const test = yield* setup(0.5);
        yield* Option.getOrThrow(yield* test.answer({ prepared })).close;
        yield* test.awaitState((state) => state.phase === "backoff");
        yield* TestClock.adjust(yield* test.delay);
        // Second failure in a row: an unstable loss next climbs to 6000 ms.
        yield* test.answer(unavailable);
        yield* TestClock.adjust(yield* test.delay);
        const session = Option.getOrThrow(yield* test.answer({ prepared }));

        if (row.wallClockSetBack) yield* setWallClockBack;
        yield* TestClock.adjust(row.upFor);
        yield* session.close;
        yield* test.awaitState((state) => state.phase === "backoff");
        assert.strictEqual(yield* test.delay, row.delay);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a running probe's deadline when the wall clock is set back", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5);
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "network-changed");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust("10 seconds");
      yield* setWallClockBack;
      // A signal during the probe measures the time left again.
      yield* Queue.offer(test.wakeups, "network-changed");
      yield* TestClock.adjust(4999);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* Queue.size(test.attempts), 1);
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

  // A host that does not answer a fresh request either leaves the probe its whole deadline.
  it.effect.each([
    { signal: "network-changed", host: "http://127.0.0.1:3883/", timeout: 3000, checks: 3 },
    { signal: "network-changed", host: LAN, timeout: 3000, checks: 3 },
    { signal: "network-changed", host: TAILNET, timeout: 15000, checks: 15 },
    {
      signal: "network-changed",
      host: "https://toolspell.example.com/",
      timeout: 15000,
      checks: 15,
    },
    { signal: "offline", host: "https://toolspell.example.com/", timeout: 3000, checks: 3 },
  ] as const)("probes a live session at $host on $signal within $timeout ms", (row) =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { httpBaseUrl: row.host });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      if (row.signal === "offline") yield* test.report("offline");
      else yield* Queue.offer(test.wakeups, row.signal);
      yield* Queue.take(session.probes);
      yield* TestClock.adjust(row.timeout - 1);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual(yield* test.generation, 2);
      assert.strictEqual(yield* Ref.get(test.hostChecks), row.checks);
    }).pipe(Effect.scoped),
  );

  it.effect("replaces a session when a retry lands late in a slow foreground probe", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5);
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "application-active");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust("13 seconds");
      // The retry's own deadline falls after the foreground one, but it still asks for a definite
      // answer, so the first miss is not forgiven.
      yield* test.supervisor.retryNow;
      yield* TestClock.adjust(1999);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual(yield* test.generation, 2);
    }).pipe(Effect.scoped),
  );
});

describe("EnvironmentSupervisor silent socket check", () => {
  it.effect(
    "replaces a LAN socket that stays silent while its host answers afresh, at once and with the ladder reset",
    () =>
      Effect.gen(function* () {
        const test = yield* setup(0.5, { httpBaseUrl: LAN, checkHost: hostAnswers });
        // Two failures first: a replacement on the ladder would wait, and its failure climb on.
        for (const _ of [1, 2]) {
          yield* test.answer(unavailable);
          yield* TestClock.adjust(yield* test.delay);
        }
        const session = Option.getOrThrow(yield* test.answer({ prepared }));

        yield* Queue.offer(test.wakeups, "network-changed");
        yield* Queue.take(session.probes);
        yield* TestClock.adjust(499);
        assert.strictEqual(yield* Queue.size(test.attempts), 0);
        yield* TestClock.adjust(1);
        // No backoff: the next attempt starts without the clock moving.
        yield* test.answer(unavailable);
        assert.strictEqual(yield* test.delay, 1500);
        assert.strictEqual(yield* Ref.get(test.hostChecks), 1);
      }).pipe(Effect.scoped),
  );

  it.effect("replaces a remote socket only after 2.5 seconds of silence", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { checkHost: hostAnswers });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "network-changed");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust(2499);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual(yield* test.generation, 2);
      assert.strictEqual(yield* Ref.get(test.hostChecks), 1);
    }).pipe(Effect.scoped),
  );

  // A socket stalls in the foreground (no wakeup, retry or network change) while its host keeps
  // answering fresh requests.
  it.effect(
    "replaces a tailnet socket that leaves a request unanswered while connected, before the ping timeout",
    () =>
      Effect.gen(function* () {
        const test = yield* setup(0.5, { httpBaseUrl: TAILNET, checkHost: hostAnswers });
        const session = Option.getOrThrow(yield* test.answer({ prepared }));

        yield* Ref.set(session.awaitingReply, true);
        // The first check notes the request; the next one, finding no frame since, probes.
        yield* TestClock.adjust(1999);
        assert.strictEqual(yield* Queue.size(session.probes), 0);
        yield* TestClock.adjust(1);
        yield* Queue.take(session.probes);
        yield* TestClock.adjust(2499);
        assert.strictEqual(yield* Queue.size(test.attempts), 0);
        yield* TestClock.adjust(1);
        yield* test.answer({ prepared });
        assert.strictEqual(yield* test.generation, 2);
      }).pipe(Effect.scoped),
  );

  it.effect("never probes an idle session", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { checkHost: hostAnswers });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Queue.size(session.probes), 0);
      assert.strictEqual(yield* Ref.get(test.hostChecks), 0);
      assert.strictEqual(yield* test.generation, 1);
    }).pipe(Effect.scoped),
  );

  // A large answer arrives in parts on a 4,000 B/s link. 2 KiB parts land every half second, inside
  // the unanswered request check; T3's 48 KiB parts land every 12 seconds, so a host that answers
  // HTTP gets the live socket replaced before its first part.
  it.effect.each([
    { partsEvery: "500 millis", host: target.httpBaseUrl, replacedAfter: undefined },
    { partsEvery: "12 seconds", host: target.httpBaseUrl, replacedAfter: 4500 },
    { partsEvery: "12 seconds", host: LAN, replacedAfter: 2500 },
  ] as const)(
    "keeps a waiting request's socket only while its parts arrive often enough: every $partsEvery from $host",
    (row) =>
      Effect.gen(function* () {
        const test = yield* setup(0.5, { httpBaseUrl: row.host, checkHost: hostAnswers });
        const session = Option.getOrThrow(yield* test.answer({ prepared }));

        yield* Ref.set(session.awaitingReply, true);
        yield* receiveEvery(session, row.partsEvery, 20);
        if (row.replacedAfter === undefined) {
          yield* TestClock.adjust("1 minute");
          assert.strictEqual(yield* Queue.size(session.probes), 0);
          assert.strictEqual(yield* Ref.get(test.hostChecks), 0);
          assert.strictEqual(yield* test.generation, 1);
          return;
        }
        yield* TestClock.adjust(row.replacedAfter - 1);
        assert.strictEqual(yield* Queue.size(test.attempts), 0);
        yield* TestClock.adjust(1);
        yield* test.answer({ prepared });
        assert.strictEqual(yield* test.generation, 2);
      }).pipe(Effect.scoped),
  );

  // The probe's reply waits behind a large answer the server already wrote, so on a slow link a
  // live socket still delivers data past the probe deadline. Pongs alone prove nothing more than
  // a wedged server that still answers pings.
  it.effect.each([
    { frames: "data", replacedAfter: 30_000 },
    { frames: "pong", replacedAfter: 15_000 },
  ] as const)(
    "replaces a probed socket whose host answers $replacedAfter ms in while $frames frames arrive until 14.5 s",
    (row) =>
      Effect.gen(function* () {
        const test = yield* setup(0.5, { checkHost: hostAnswers });
        const session = Option.getOrThrow(yield* test.answer({ prepared }));

        yield* Ref.set(session.awaitingReply, true);
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(session.probes);
        yield* receiveEvery(session, "500 millis", 29, row.frames);
        yield* TestClock.adjust(row.replacedAfter - 1);
        assert.strictEqual(yield* Queue.size(test.attempts), 0);
        assert.strictEqual(yield* test.generation, 1);
        yield* TestClock.adjust(1);
        yield* test.answer({ prepared });
        assert.strictEqual(yield* test.generation, 2);
      }).pipe(Effect.scoped),
  );

  // A frame early in a check proves the socket alive, except after a wakeup: frames that queued
  // while the device slept arrive then too, so that check counts only frames after 500 ms.
  it.effect.each([
    { trigger: "a retry", replaced: false },
    { trigger: "an unanswered request", replaced: false },
    { trigger: "a network change wakeup", replaced: true },
  ] as const)(
    "on $trigger, a frame at 480 ms and a host answering at 550 ms replace the socket: $replaced",
    (row) =>
      Effect.gen(function* () {
        const test = yield* setup(0.5, {
          httpBaseUrl: LAN,
          checkHost: () => Effect.sleep("50 millis").pipe(Effect.as("answered" as const)),
        });
        const session = Option.getOrThrow(yield* test.answer({ prepared }));

        if (row.trigger === "a retry") yield* test.supervisor.retryNow;
        if (row.trigger === "a network change wakeup") {
          yield* Queue.offer(test.wakeups, "network-changed");
        }
        if (row.trigger === "an unanswered request") {
          yield* Ref.set(session.awaitingReply, true);
          yield* TestClock.adjust("2 seconds");
        }
        const probe = yield* Queue.take(session.probes);
        yield* TestClock.adjust(480);
        yield* receive(session);
        yield* TestClock.adjust(69);
        assert.strictEqual(yield* Queue.size(test.attempts), 0);
        yield* TestClock.adjust(1);
        if (row.replaced) {
          yield* test.answer({ prepared });
          assert.strictEqual(yield* test.generation, 2);
          return;
        }
        yield* reply(session, probe);
        yield* TestClock.adjust("20 seconds");
        assert.strictEqual(yield* Queue.size(test.attempts), 0);
        assert.strictEqual(yield* test.generation, 1);
      }).pipe(Effect.scoped),
  );

  it.effect("checks the host again when one check goes unanswered", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, {
        httpBaseUrl: LAN,
        checkHost: (check) => Effect.succeed(check === 1 ? "silent" : "answered"),
      });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "network-changed");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust(1499);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual(yield* Ref.get(test.hostChecks), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps waiting for the probe when a frame arrives during the host check", () =>
    Effect.gen(function* () {
      const current = yield* Deferred.make<FakeSession>();
      const test = yield* setup(0.5, {
        httpBaseUrl: LAN,
        checkHost: () =>
          Deferred.await(current).pipe(
            Effect.flatMap((session) => receive(session)),
            Effect.as("answered" as const),
          ),
      });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));
      yield* Deferred.succeed(current, session);

      yield* Queue.offer(test.wakeups, "network-changed");
      const probe = yield* Queue.take(session.probes);
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.succeed(probe, undefined);
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      assert.strictEqual(yield* test.generation, 1);
    }).pipe(Effect.scoped),
  );

  // A slow path delays the fresh request as much as the probe.
  it.effect.each([
    { trigger: "network-changed", host: "https://toolspell.example.com/" },
    { trigger: "an unanswered request", host: LAN },
  ] as const)("gives a live socket at $host 15 seconds to answer a probe on $trigger", (row) =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { httpBaseUrl: row.host });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      if (row.trigger === "network-changed") {
        yield* Queue.offer(test.wakeups, "network-changed");
      } else {
        yield* Ref.set(session.awaitingReply, true);
        yield* TestClock.adjust("2 seconds");
      }
      const probe = yield* Queue.take(session.probes);
      yield* TestClock.adjust("4 seconds");
      yield* reply(session, probe);
      yield* TestClock.adjust("20 seconds");
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      assert.strictEqual(yield* test.generation, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a foreground probe to its own deadline", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { httpBaseUrl: LAN, checkHost: hostAnswers });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "application-active");
      const probe = yield* Queue.take(session.probes);
      yield* TestClock.adjust("4 seconds");
      yield* reply(session, probe);
      yield* TestClock.adjust("20 seconds");
      assert.strictEqual(yield* Ref.get(test.hostChecks), 0);
      assert.strictEqual(yield* test.generation, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("checks the host afresh when the network changes after a frame", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { checkHost: hostAnswers });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "network-changed");
      yield* Queue.take(session.probes);
      yield* wakeAfter(test.wakeups, "1 second", "network-changed");
      yield* TestClock.adjust("1500 millis");
      yield* receive(session);
      // The running check sees the frame at 1.6 s, so a fresh one starts then.
      yield* TestClock.adjust(2599);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual(yield* test.generation, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("replaces a silent socket even while the network reports offline", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { httpBaseUrl: LAN, checkHost: hostAnswers });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* test.report("offline");
      yield* Queue.take(session.probes);
      yield* TestClock.adjust(499);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual(yield* test.generation, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("checks the host when a network change arrives during a foreground probe", () =>
    Effect.gen(function* () {
      const test = yield* setup(0.5, { httpBaseUrl: LAN, checkHost: hostAnswers });
      const session = Option.getOrThrow(yield* test.answer({ prepared }));

      yield* Queue.offer(test.wakeups, "application-active");
      yield* Queue.take(session.probes);
      yield* wakeAfter(test.wakeups, "100 millis", "network-changed");
      yield* TestClock.adjust(599);
      assert.strictEqual(yield* Queue.size(test.attempts), 0);
      yield* TestClock.adjust(1);
      yield* test.answer({ prepared });
      assert.strictEqual(yield* test.generation, 2);
    }).pipe(Effect.scoped),
  );
});
