// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/supervisor.ts.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import { answersQuickly } from "./hostKind.ts";
import {
  ConnectionTransientError,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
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
// A probe still unanswered this long checks the host with a fresh request. If the host answers
// while the socket stays silent, the socket is dead.
const SILENT_SOCKET_CHECK_AFTER = "500 millis";
const SILENT_SOCKET_RECHECK_EVERY = "1 second";
const FRAME_CHECK_EVERY = "100 millis";
// A request no frame has followed for this long checks the socket, which the ping timeout would
// otherwise leave stalled for 15 seconds or more. Large answers come in parts sized to arrive
// within it on a slow link (`@toolspell/shared/socketFrameParts`).
const UNANSWERED_REQUEST_CHECK_EVERY = "1 second";
// Off the LAN one lost packet can stall a live socket for a second, so a remote socket must stay
// silent this long. It must end before QUICK_CONNECTION_PROBE_TIMEOUT so a probe replaces a
// silent socket instead of timing out.
const REMOTE_SILENT_SOCKET_AFTER = "2500 millis";
const BACKOFF_RESET_AFTER = "30 seconds";

type SupervisorSignal =
  | { readonly _tag: "RetryRequested" }
  | { readonly _tag: "NetworkChanged"; readonly network: NetworkStatus }
  | { readonly _tag: "Wakeup"; readonly reason: ConnectionWakeups.ConnectionWakeup };

// What a live session reacts to: a queued signal, or its own check finding a request that the
// socket never answered.
type SessionSignal = SupervisorSignal | { readonly _tag: "RequestUnanswered" };

type AttemptOutcome =
  | {
      readonly _tag: "Interrupted";
      readonly established: false;
      readonly stable: false;
      readonly resetRetry: boolean;
    }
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
  | Connectivity.Connectivity
  | ConnectionWakeups.ConnectionWakeups
  | Scope.Scope
> {
  const { target } = entry;
  const { environmentId } = target;
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const nearby = answersQuickly(target.httpBaseUrl);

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
    return { connection: next, live };
  });

  // An explicit retry restarts a running attempt, which may have stalled, and so does the network
  // coming back after the device reported it gone. True when the retry ladder starts over.
  // Untraced: the attempt's own spans cover it.
  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* () {
    let deviceOffline = (yield* connectivity.status) === "offline";
    for (;;) {
      const next = yield* Queue.take(signals);
      if (next._tag === "RetryRequested" && (yield* Ref.get(resetRetryState))) return false;
      if (next._tag === "NetworkChanged") {
        if (next.network === "offline") deviceOffline = true;
        else if (deviceOffline) return true;
      }
    }
  });

  const probeTimeoutFor = (next: SessionSignal): Duration.Input | undefined => {
    switch (next._tag) {
      case "RetryRequested":
        return QUICK_CONNECTION_PROBE_TIMEOUT;
      case "NetworkChanged":
        return next.network === "offline" ? QUICK_CONNECTION_PROBE_TIMEOUT : undefined;
      case "Wakeup":
        if (next.reason === "application-active") return CONNECTION_PROBE_TIMEOUT;
        if (next.reason === "network-changed") {
          return nearby ? QUICK_CONNECTION_PROBE_TIMEOUT : CONNECTION_PROBE_TIMEOUT;
        }
        return undefined;
      case "RequestUnanswered":
        return CONNECTION_PROBE_TIMEOUT;
    }
  };

  const isForegroundProbe = (next: SessionSignal) =>
    next._tag === "Wakeup" && next.reason === "application-active";

  // Frames that queued while the device slept arrive just after a wakeup and prove nothing.
  const drainsQueuedFrames = (next: SessionSignal) => next._tag === "Wakeup";

  // Ends "silent" when the host answers a fresh request while the socket delivers nothing, as when
  // a suspended device's socket dies without a close event, and "alive" once the socket delivers a
  // frame. A slow or unreachable host never ends it.
  const awaitSilentSocket = Effect.fn("EnvironmentSupervisor.awaitSilentSocket")(function* (
    connection: PreparedConnection,
    live: RpcSession.RpcSession,
    afterWakeup: boolean,
  ) {
    const startedAt = yield* Clock.monotonicTimeNanos;
    const firstCheck = Effect.sleep(SILENT_SOCKET_CHECK_AFTER);
    // Improved over T3, which counts only frames after the first 500 ms for every check: only after
    // a wakeup can those be queued ones, so otherwise an early frame already proves the socket alive.
    if (afterWakeup) yield* firstCheck;
    const framesBefore = yield* live.inboundFrames;
    const socketSilent = live.inboundFrames.pipe(Effect.map((frames) => frames === framesBefore));
    // The session only counts frames, so a host check slower than the probe deadline would
    // otherwise hide a frame until after the socket is replaced.
    const frameArrives = Effect.sleep(FRAME_CHECK_EVERY).pipe(
      Effect.andThen(socketSilent),
      Effect.repeat({ while: (silent) => silent }),
      Effect.as("alive" as const),
    );
    const hostAnswersWhileSilent = Effect.gen(function* () {
      if (!afterWakeup) yield* firstCheck;
      // A radio still waking up or a stale pooled connection can fail one check.
      while ((yield* resolver.checkHost(connection)) !== "answered") {
        yield* Effect.sleep(SILENT_SOCKET_RECHECK_EVERY);
      }
      if (!nearby) {
        const silentFor = (yield* Clock.monotonicTimeNanos) - startedAt;
        const remaining = Duration.toNanosUnsafe(REMOTE_SILENT_SOCKET_AFTER) - silentFor;
        if (remaining > 0n) yield* Effect.sleep(Duration.nanos(remaining));
      }
      return (yield* socketSilent) ? ("silent" as const) : ("alive" as const);
    });
    return yield* Effect.race(hostAnswersWhileSilent, frameArrives);
  });

  // A retry, a wakeup, or an offline report probes the live session instead of replacing it: a
  // healthy socket stays (the offline report is often wrong, as for a server on this machine).
  // Only an unanswered probe, or a silent socket whose host answers afresh, ends the session.
  // Untraced: it lasts as long as the session.
  const monitorSession = Effect.fnUntraced(function* (
    connection: PreparedConnection,
    live: RpcSession.RpcSession,
  ) {
    // A probe answers an explicit retry here, so the retry must not also reset the backoff of a
    // later, unrelated failure.
    const takeSignal = Queue.take(signals).pipe(
      Effect.tap((next) =>
        next._tag === "RetryRequested" ? Ref.set(resetRetryState, false) : Effect.void,
      ),
    );
    // Ends once a request sent before one check still has no frame after the next, so an idle
    // socket is never checked.
    const requestUnanswered = Effect.gen(function* () {
      let awaitingAtFrames: number | undefined;
      for (;;) {
        yield* Effect.sleep(UNANSWERED_REQUEST_CHECK_EVERY);
        const frames = yield* live.inboundFrames;
        if (awaitingAtFrames === frames) return { _tag: "RequestUnanswered" } as const;
        awaitingAtFrames = (yield* live.awaitingReply) ? frames : undefined;
      }
    });
    for (;;) {
      const next: SessionSignal = yield* Effect.raceFirst(takeSignal, requestUnanswered);
      const probeTimeout = probeTimeoutFor(next);
      if (probeTimeout === undefined) continue;
      yield* Ref.set(probeUnanswered, true);
      let probe = yield* Effect.forkChild(live.probe);
      // A busy server can miss one foreground probe while the socket is healthy, so the first
      // miss asks again and only the follow-up's miss replaces the session.
      let toleratesMiss = isForegroundProbe(next);
      let silentSocket: Fiber.Fiber<"silent" | "alive"> | undefined;
      // A signal during a running check, such as a network change that kills the socket, needs a
      // fresh check only if the running one sees a frame.
      let recheck = false;
      let checkAfterWakeup = false;
      const startSilentSocketCheck = Effect.gen(function* () {
        silentSocket = yield* Effect.forkChild(
          awaitSilentSocket(connection, live, checkAfterWakeup),
        );
        recheck = false;
        checkAfterWakeup = false;
      });
      // The foreground probe allows a busy host 15 seconds, and a busy host can answer a fresh
      // request before a queued probe.
      const armSilentSocketCheck = Effect.fnUntraced(function* (signal: SessionSignal) {
        if (isForegroundProbe(signal)) return;
        if (drainsQueuedFrames(signal)) checkAfterWakeup = true;
        if (silentSocket !== undefined) {
          recheck = true;
          return;
        }
        yield* startSilentSocketCheck;
      });
      yield* armSilentSocketCheck(next);
      const stopProbe = Effect.suspend(() =>
        Effect.all(
          [Fiber.interrupt(probe), silentSocket ? Fiber.interrupt(silentSocket) : Effect.void],
          { discard: true },
        ),
      );
      // Improved over T3, which replaces the socket at the deadline: the probe's reply can queue
      // behind a long answer the server already wrote, so data still arriving earns another one.
      // Pongs do not: a wedged server can still answer pings.
      let deadlineTimeout = probeTimeout;
      let deadline = 0n;
      let dataFramesAtDeadline = 0;
      const setDeadline = Effect.fnUntraced(function* (timeout: Duration.Input) {
        deadlineTimeout = timeout;
        deadline = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(timeout);
        dataFramesAtDeadline = yield* live.inboundDataFrames;
      });
      yield* setDeadline(probeTimeout);
      for (;;) {
        const remaining = deadline - (yield* Clock.monotonicTimeNanos);
        const event = yield* Effect.raceAllFirst([
          Fiber.await(probe).pipe(
            Effect.map((exit) => ({ _tag: "ProbeCompleted" as const, exit })),
          ),
          takeSignal.pipe(Effect.map((signal) => ({ _tag: "Signal" as const, signal }))),
          Effect.sleep(Duration.nanos(remaining > 0n ? remaining : 0n)).pipe(
            Effect.as({ _tag: "TimedOut" as const }),
          ),
          (silentSocket ? Fiber.join(silentSocket) : Effect.never).pipe(
            Effect.map((check) =>
              check === "silent"
                ? { _tag: "SocketSilent" as const }
                : { _tag: "SocketAlive" as const },
            ),
          ),
        ]);
        if (event._tag === "SocketAlive") {
          silentSocket = undefined;
          if (recheck) yield* startSilentSocketCheck;
          continue;
        }
        if (event._tag === "SocketSilent") {
          // The host is reachable, so the socket is replaced at once, even while the network
          // reports offline: `probeUnanswered` skips the backoff.
          yield* stopProbe;
          return yield* new ConnectionTransientError({ environmentId, reason: "timeout" });
        }
        if (event._tag === "TimedOut") {
          if ((yield* live.inboundDataFrames) !== dataFramesAtDeadline) {
            yield* setDeadline(deadlineTimeout);
            continue;
          }
          if (toleratesMiss) {
            toleratesMiss = false;
            yield* Fiber.interrupt(probe);
            probe = yield* Effect.forkChild(live.probe);
            yield* setDeadline(probeTimeout);
            continue;
          }
          yield* stopProbe;
          return yield* new ConnectionTransientError({ environmentId, reason: "timeout" });
        }
        if (event._tag === "ProbeCompleted") {
          if (silentSocket) yield* Fiber.interrupt(silentSocket);
          if (Exit.isSuccess(event.exit)) yield* Ref.set(probeUnanswered, false);
          yield* event.exit;
          break;
        }
        // A signal during a probe wants a definite answer, by its own deadline if that is sooner.
        const signalTimeout = probeTimeoutFor(event.signal);
        if (signalTimeout === undefined) continue;
        if (!isForegroundProbe(event.signal)) toleratesMiss = false;
        yield* armSilentSocketCheck(event.signal);
        const signalDeadline =
          (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(signalTimeout);
        if (signalDeadline < deadline) yield* setDeadline(signalTimeout);
      }
    }
  });

  let generation = 0;
  const runAttempt = Effect.fnUntraced(function* (attempt: number) {
    const establishment = yield* Effect.raceAllFirst([
      establish().pipe(
        Effect.exit,
        Effect.map((exit) => ({ _tag: "Completed" as const, exit })),
      ),
      waitForEstablishmentInterrupt().pipe(
        Effect.map((resetRetry) => ({ _tag: "Interrupted" as const, resetRetry })),
      ),
      Effect.sleep(CONNECTION_ESTABLISHMENT_TIMEOUT).pipe(Effect.as({ _tag: "TimedOut" as const })),
    ]);
    if (establishment._tag === "Interrupted") {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: establishment.resetRetry,
      } satisfies AttemptOutcome;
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

    const { connection, live } = establishment.exit.value;
    generation += 1;
    yield* SubscriptionRef.set(session, Option.some(live));
    yield* SubscriptionRef.set(state, {
      phase: "connected",
      attempt,
      generation,
      lastFailure: null,
      retryAt: null,
    });
    const connectedAt = yield* Clock.monotonicTimeNanos;
    const ended = yield* Effect.raceFirst(live.closed, monitorSession(connection, live)).pipe(
      Effect.exit,
    );
    const stable =
      (yield* Clock.monotonicTimeNanos) - connectedAt >=
      Duration.toNanosUnsafe(BACKOFF_RESET_AFTER);
    return {
      _tag: "Failure",
      established: true,
      stable,
      error: Exit.isFailure(ended)
        ? yield* attemptError(ended.cause)
        : new ConnectionTransientError({ environmentId, reason: "transport" }),
    } satisfies AttemptOutcome;
  });

  // Ends early on any signal; true when it was a wakeup, which starts the retry ladder over.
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
      if (outcome._tag === "Interrupted") {
        if (outcome.resetRetry) {
          failureCount = 0;
          lastFailure = null;
        }
        continue;
      }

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
  // A defect in a listener would otherwise end it for good, silently. Untraced: a span here would
  // stay open for the supervisor's whole lifetime.
  const keepRunning = Effect.fnUntraced(
    function* (task: string, effect: Effect.Effect<void>, onRestart?: Effect.Effect<void>) {
      let current = effect;
      for (;;) {
        const exit = yield* Effect.exit(current);
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
        yield* Effect.logError("Connection supervisor task failed; restarting it.").pipe(
          Effect.annotateLogs({
            "environment.id": environmentId,
            task,
            ...safeErrorLogAttributes(Cause.squash(exit.cause)),
          }),
        );
        yield* Effect.sleep(RETRY_BASE_DELAY_MS);
        current = onRestart === undefined ? effect : onRestart.pipe(Effect.andThen(effect));
      }
    },
    (self) => Effect.forkScoped(self),
  );

  // The primary environment may be a server on this machine, so the device reporting offline
  // (often wrongly) never parks it; the report only probes the live session.
  const targetNetwork = (network: NetworkStatus) => (network === "offline" ? "unknown" : network);
  let network = targetNetwork(yield* connectivity.status);
  const applyNetwork = (reported: NetworkStatus) =>
    Effect.suspend(() => {
      const next = targetNetwork(reported);
      if (next === network) return Effect.void;
      network = next;
      return Queue.offer(signals, { _tag: "NetworkChanged", network: reported });
    });
  // A restarted listener may have missed changes while it was down.
  yield* keepRunning(
    "network-listener",
    connectivity.changes.pipe(Stream.runForEach(applyNetwork)),
    connectivity.status.pipe(Effect.flatMap(applyNetwork)),
  );
  yield* keepRunning(
    "wakeup-listener",
    wakeups.changes.pipe(
      Stream.runForEach((reason) => Queue.offer(signals, { _tag: "Wakeup", reason })),
    ),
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
