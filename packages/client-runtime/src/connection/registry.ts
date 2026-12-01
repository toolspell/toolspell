// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/registry.ts.
import { EnvironmentId } from "@toolspell/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry, PrimaryConnectionRegistration } from "./catalog.ts";
import type * as Connectivity from "./connectivity.ts";
import type { SupervisorConnectionState } from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

export class EnvironmentNotRegisteredError extends Schema.TaggedError<EnvironmentNotRegisteredError>()(
  "EnvironmentNotRegisteredError",
  { environmentId: EnvironmentId },
) {
  override get message() {
    return "This environment is not connected.";
  }
}

/**
 * Every environment this client connects to, keyed by environment id, each with its own
 * supervisor in its own scope. Removing an environment closes that scope and its connection.
 */
export class EnvironmentRegistry extends Context.Service<
  EnvironmentRegistry,
  {
    readonly entries: SubscriptionRef.SubscriptionRef<
      ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
    >;
    /** Makes the platform's environments exactly these; an unchanged one keeps its connection. */
    readonly reconcilePlatform: (
      registrations: ReadonlyArray<PrimaryConnectionRegistration>,
    ) => Effect.Effect<void>;
    readonly remove: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, EnvironmentNotRegisteredError>;
    readonly retryNow: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, EnvironmentNotRegisteredError>;
    readonly stateChanges: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<SupervisorConnectionState, EnvironmentNotRegisteredError>;
    readonly run: <A, E, R>(
      environmentId: EnvironmentId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
    readonly runStream: <A, E, R>(
      environmentId: EnvironmentId,
      stream: Stream.Stream<A, E, R>,
    ) => Stream.Stream<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
  }
>()("@toolspell/client-runtime/connection/registry/EnvironmentRegistry") {}

interface EnvironmentServiceScope {
  readonly entry: ConnectionCatalogEntry;
  readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  readonly scope: Scope.Closeable;
}

const make = Effect.gen(function* () {
  const registryScope = yield* Scope.Scope;
  const context = yield* Effect.context<
    | ConnectionResolver.ConnectionResolver
    | RpcSession.RpcSessionFactory
    | Connectivity.Connectivity
    | ConnectionWakeups.ConnectionWakeups
  >();
  const lock = yield* Semaphore.make(1);
  const services = new Map<EnvironmentId, EnvironmentServiceScope>();
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map(),
  );
  const publish = Effect.suspend(() =>
    SubscriptionRef.set(
      entries,
      new Map([...services].map(([id, service]) => [id, service.entry])),
    ),
  );

  const close = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const service = services.get(environmentId);
    if (service === undefined) return;
    services.delete(environmentId);
    yield* Scope.close(service.scope, Exit.void);
  });

  const start = Effect.fnUntraced(function* (entry: ConnectionCatalogEntry) {
    const scope = yield* Scope.fork(registryScope);
    const supervisor = yield* EnvironmentSupervisor.make(entry).pipe(
      Scope.provide(scope),
      Effect.provideContext(context),
    );
    services.set(entry.target.environmentId, { entry, supervisor, scope });
  });

  const reconcilePlatform = Effect.fn("EnvironmentRegistry.reconcilePlatform")(function* (
    registrations: ReadonlyArray<PrimaryConnectionRegistration>,
  ) {
    const wanted = new Map(
      registrations.map((registration) => [
        registration.target.environmentId,
        { target: registration.target } satisfies ConnectionCatalogEntry,
      ]),
    );
    for (const [environmentId, current] of services) {
      const next = wanted.get(environmentId);
      if (next === undefined || !Equal.equals(current.entry.target, next.target)) {
        yield* close(environmentId);
      }
    }
    for (const [environmentId, entry] of wanted) {
      if (!services.has(environmentId)) yield* start(entry);
    }
    yield* publish;
  }, lock.withPermits(1));

  const lookup = (environmentId: EnvironmentId) =>
    Effect.suspend(() => {
      const service = services.get(environmentId);
      return service === undefined
        ? Effect.fail(new EnvironmentNotRegisteredError({ environmentId }))
        : Effect.succeed(service.supervisor);
    });

  const remove = Effect.fn("EnvironmentRegistry.remove")(function* (environmentId: EnvironmentId) {
    yield* lookup(environmentId);
    yield* close(environmentId);
    yield* publish;
  }, lock.withPermits(1));

  const retryNow = (environmentId: EnvironmentId) =>
    lookup(environmentId).pipe(Effect.flatMap((supervisor) => supervisor.retryNow));

  const stateChanges = (environmentId: EnvironmentId) =>
    Stream.unwrap(
      lookup(environmentId).pipe(
        Effect.map((supervisor) => SubscriptionRef.changes(supervisor.state)),
      ),
    );

  const run = <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
    Effect.provideServiceEffect(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      lookup(environmentId),
    );

  const runStream = <A, E, R>(environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
    Stream.unwrap(
      lookup(environmentId).pipe(
        Effect.map((supervisor) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ),
    );

  return EnvironmentRegistry.of({
    entries,
    reconcilePlatform,
    remove,
    retryNow,
    stateChanges,
    run,
    runStream,
  });
});

export const layer = Layer.effect(EnvironmentRegistry, make);
