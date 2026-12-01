// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/supervisor.ts.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import {
  ConnectionTransientError,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 300_000;
const SESSION_LOSS_RETRY_DELAY_MS = 250;
// A cold server with a large database can take this long to answer, and that is no reason to
// drop an attempt that would succeed.
export const CONNECTION_ESTABLISHMENT_TIMEOUT = "15 seconds";
const CONNECTION_PROBE_TIMEOUT = "15 seconds";
const QUICK_CONNECTION_PROBE_TIMEOUT = "3 seconds";
const BACKOFF_RESET_AFTER_MS = 30_000;

type SupervisorSignal =
  | { readonly _tag: "RetryRequested" }
  | { readonly _tag: "Wakeup"; readonly reason: ConnectionWakeups.ConnectionWakeup };

type AttemptOutcome =
  | { readonly _tag: "Interrupted"; readonly established: false; readonly stable: false }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly error: ConnectionAttemptError;
    };

/** Capped exponential backoff with jitter: the delay falls in the upper half of its ceiling. */
export const retryDelayMs = (failureCount: number, random: number) => {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failureCount + 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
};

/**
 * Owns one environment's connection: the only place that connects, retries, and backs off.
 * Preparing an attempt and opening its session are single tries; a session never reconnects on
 * its own, so views follow `session` to the replacement.
 */
export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: ConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    /** Probes a live session, or starts the next attempt now with the backoff reset. */
    readonly retryNow: Effect.Effect<void>;
  }
>()("@toolspell/client-runtime/connection/supervisor/EnvironmentSupervisor") {}

export const make = Effect.fn("EnvironmentSupervisor.make")(function* (
  entry: ConnectionCatalogEntry,
): Effect.fn.Return<
  EnvironmentSupervisor["Service"],
  never,
  | ConnectionResolver.ConnectionResolver
  | RpcSession.RpcSessionFactory
  | ConnectionWakeups.ConnectionWakeups
  | Scope.Scope
> {
  const { target } = entry;
  const { environmentId } = target;
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;

  const signals = yield* Queue.unbounded<SupervisorSignal>();
  // Set by `retryNow` until the loop has taken it, so the retry also resets the backoff.
  const resetRetryState = yield* Ref.make(false);
  const probeUnanswered = yield* Ref.make(false);
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
    phase: "connecting",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    retryAt: null,
  });
  const session = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
  const prepared = yield* SubscriptionRef.make(Option.none<PreparedConnection>());
  const clearLease = Effect.all(
    [SubscriptionRef.set(session, Option.none()), SubscriptionRef.set(prepared, Option.none())],
    { discard: true },
  );

  const logUnexpected = (cause: Cause.Cause<unknown>) =>
    Effect.logError("Connection attempt failed unexpectedly.", cause).pipe(
      Effect.annotateLogs({ "environment.id": environmentId }),
    );

  // A defect or interruption here is a bug, not a server answer; it retries like a dropped socket.
  const attemptError = (cause: Cause.Cause<ConnectionAttemptError>) => {
    const failure = cause.reasons.find(Cause.isFailReason);
    return failure !== undefined
      ? Effect.succeed(failure.error)
      : logUnexpected(cause).pipe(
          Effect.as(new ConnectionTransientError({ environmentId, reason: "transport" })),
        );
  };

  const establish = Effect.fnUntraced(function* () {
    const next = yield* resolver.prepare(entry);
    yield* SubscriptionRef.set(prepared, Option.some(next));
    const live = yield* sessions.connect(next);
    yield* live.ready;
    return live;
  });

  // An explicit retry restarts a running attempt, which may have stalled.
  const waitForRetryDuringAttempt = Effect.fnUntraced(function* () {
    for (;;) {
      const next = yield* Queue.take(signals);
      if (next._tag === "RetryRequested" && (yield* Ref.get(resetRetryState))) return;
    }
  });

  // A retry or wakeup probes the live session instead of replacing it: a healthy socket stays.
  // Only an unanswered probe ends the session.
  const monitorSession = Effect.fnUntraced(function* (live: RpcSession.RpcSession) {
    for (;;) {
      const next = yield* Queue.take(signals);
      if (next._tag === "RetryRequested") yield* Ref.set(resetRetryState, false);
      yield* Ref.set(probeUnanswered, true);
      yield* live.probe.pipe(
        Effect.timeoutOrElse({
          duration:
            next._tag === "RetryRequested"
              ? QUICK_CONNECTION_PROBE_TIMEOUT
              : CONNECTION_PROBE_TIMEOUT,
          orElse: () =>
            Effect.fail(new ConnectionTransientError({ environmentId, reason: "timeout" })),
        }),
      );
      yield* Ref.set(probeUnanswered, false);
    }
  });

  let generation = 0;
  const runAttempt = Effect.fnUntraced(function* (attempt: number) {
    const establishment = yield* Effect.raceAllFirst([
      establish().pipe(
        Effect.exit,
        Effect.map((exit) => ({ _tag: "Completed" as const, exit })),
      ),
      waitForRetryDuringAttempt().pipe(Effect.as({ _tag: "Interrupted" as const })),
      Effect.sleep(CONNECTION_ESTABLISHMENT_TIMEOUT).pipe(Effect.as({ _tag: "TimedOut" as const })),
    ]);
    if (establishment._tag === "Interrupted") {
      return { _tag: "Interrupted", established: false, stable: false } satisfies AttemptOutcome;
    }
    if (establishment._tag === "TimedOut") {
      return {
        _tag: "Failure",
        established: false,
        stable: false,
        error: new ConnectionTransientError({ environmentId, reason: "timeout" }),
      } satisfies AttemptOutcome;
    }
    if (Exit.isFailure(establishment.exit)) {
      return {
        _tag: "Failure",
        established: false,
        stable: false,
        error: yield* attemptError(establishment.exit.cause),
      } satisfies AttemptOutcome;
    }

    const live = establishment.exit.value;
    generation += 1;
    yield* SubscriptionRef.set(session, Option.some(live));
    yield* SubscriptionRef.set(state, {
      phase: "connected",
      attempt,
      generation,
      lastFailure: null,
      retryAt: null,
    });
    const connectedAt = yield* Clock.currentTimeMillis;
    const ended = yield* Effect.raceFirst(live.closed, monitorSession(live)).pipe(Effect.exit);
    const stable = (yield* Clock.currentTimeMillis) - connectedAt >= BACKOFF_RESET_AFTER_MS;
    return {
      _tag: "Failure",
      established: true,
      stable,
      error: Exit.isFailure(ended)
        ? yield* attemptError(ended.cause)
        : new ConnectionTransientError({ environmentId, reason: "transport" }),
    } satisfies AttemptOutcome;
  });

  // Ends early on a signal; true when it was a wakeup, which resets the backoff.
  const waitForSignal = (delayMs: number | null) => {
    const signal = Queue.take(signals).pipe(Effect.map((next) => next._tag === "Wakeup"));
    return delayMs === null
      ? signal
      : signal.pipe(
          Effect.timeoutOrElse({ duration: delayMs, orElse: () => Effect.succeed(false) }),
        );
  };

  const run = Effect.fnUntraced(function* () {
    let failureCount = 0;
    let lastFailure: ConnectionAttemptError | null = null;
    for (;;) {
      if (yield* Ref.getAndSet(resetRetryState, false)) {
        failureCount = 0;
        lastFailure = null;
      }
      const attempt = failureCount + 1;
      yield* SubscriptionRef.set(state, {
        phase: "connecting",
        attempt,
        generation,
        lastFailure,
        retryAt: null,
      });
      const outcome = yield* Effect.scoped(runAttempt(attempt)).pipe(Effect.ensuring(clearLease));
      const failedProbe = yield* Ref.getAndSet(probeUnanswered, false);
      if (outcome.established) {
        // Losing a live session is not a failed connection; its replacement reports its own.
        lastFailure = null;
        if (outcome.stable) failureCount = 0;
      }
      if (outcome._tag === "Interrupted") continue;

      const error = outcome.error;
      if (!outcome.established) lastFailure = error;
      if (error._tag !== "ConnectionTransientError") {
        yield* SubscriptionRef.set(state, {
          phase: "blocked",
          attempt,
          generation,
          lastFailure: error,
          retryAt: null,
        });
        // A wakeup starts over like a retry: the failure that blocked may be gone.
        if (yield* waitForSignal(null)) {
          failureCount = 0;
          lastFailure = null;
        }
        continue;
      }
      // The session answered nothing, so its replacement starts at once.
      if (failedProbe) {
        failureCount = 0;
        continue;
      }
      // The first loss of a live session retries almost at once; a host that keeps dropping
      // sessions still climbs the ladder.
      const firstLoss = outcome.established && failureCount === 0;
      failureCount += 1;
      const random = yield* Random.next;
      const delayMs = firstLoss
        ? Math.round(SESSION_LOSS_RETRY_DELAY_MS * (0.5 + random / 2))
        : retryDelayMs(failureCount - 1, random);
      yield* SubscriptionRef.set(state, {
        phase: "backoff",
        attempt,
        generation,
        lastFailure,
        retryAt: (yield* Clock.currentTimeMillis) + delayMs,
      });
      if (yield* waitForSignal(delayMs)) failureCount = 0;
    }
  });

  // Registered before the fibers below, so closing the scope interrupts them first.
  yield* Effect.addFinalizer(() => Queue.shutdown(signals).pipe(Effect.andThen(clearLease)));
  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) => Queue.offer(signals, { _tag: "Wakeup", reason })),
    Effect.forkScoped,
  );
  yield* run().pipe(
    Effect.catchCause((cause) =>
      logUnexpected(cause).pipe(Effect.andThen(Effect.sleep(RETRY_BASE_DELAY_MS))),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const retryNow = Ref.set(resetRetryState, true).pipe(
    Effect.andThen(Queue.offer(signals, { _tag: "RetryRequested" })),
    Effect.asVoid,
    Effect.withSpan("EnvironmentSupervisor.retryNow"),
  );

  return EnvironmentSupervisor.of({ target, state, session, prepared, retryNow });
});
