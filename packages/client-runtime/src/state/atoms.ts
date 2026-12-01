// Adapted from T3 Code (MIT): packages/client-runtime/src/state/runtime.ts.
import {
  canCall,
  type AuthScope,
  type AuthSessionId,
  type EnvironmentId,
  type ClientCommand,
  type EventSequence,
  type JobsStreamItem,
  type RpcMethod,
  type WorkspaceId,
} from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HttpClient } from "effect/http";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { loadPrimaryConnectionRegistration } from "../connection/catalog.ts";
import type { PreparedConnection, SupervisorConnectionState } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import { currentClient, EnvironmentRpcUnavailableError, followSessions } from "../rpc/client.ts";
import { makeEnvironmentHttpApiClient } from "../rpc/http.ts";
import type { RpcProtocolClient } from "../rpc/protocol.ts";
import { resubscribeOnTransientFailure } from "./resubscribe.ts";
import {
  applyJobsItem,
  applyWorkspacesItem,
  emptyJobsView,
  emptyWorkspacesView,
  type JobsView,
  type WorkspacesView,
} from "./views.ts";

/**
 * `unreachable`: no attempt reached the server yet, and the supervisor keeps retrying. `paired`
 * survives a reconnect. `unpaired` needs a pairing link, or the desktop app when the server takes
 * none (`pairable: false`); `incompatible` needs a client update. `pairable` follows the server's
 * auth policy, so a paired device offers pairing links only where the server takes them.
 */
export type Access =
  | { readonly status: "connecting" }
  | { readonly status: "unreachable" }
  | {
      readonly status: "paired";
      readonly scopes: ReadonlyArray<AuthScope>;
      readonly pairable: boolean;
    }
  | { readonly status: "unpaired"; readonly pairable: boolean }
  | { readonly status: "incompatible" };
export type ConnectionStatus = "connecting" | "connected" | "reconnecting";

interface ConnectionView {
  readonly access: Access;
  readonly connection: ConnectionStatus;
}

const CONNECTING: ConnectionView = { access: { status: "connecting" }, connection: "connecting" };
const UNREACHABLE: ConnectionView = { access: { status: "unreachable" }, connection: "connecting" };

const sameScopes = (a: ReadonlyArray<AuthScope>, b: ReadonlyArray<AuthScope>) =>
  a.length === b.length && a.every((scope, index) => scope === b[index]);

/**
 * What the UI shows for a supervisor state. Unchanged answers keep their identity. After a
 * sign-out, nothing up to `signedOutGeneration` counts as paired: the app leaves at once, even
 * when the server cannot be reached to say so, and the next session decides.
 */
export const presentConnection = (
  previous: ConnectionView,
  state: SupervisorConnectionState,
  prepared: Option.Option<PreparedConnection>,
  signedOutGeneration?: number,
): ConnectionView => {
  if (signedOutGeneration !== undefined && state.generation <= signedOutGeneration) {
    return presentConnection(
      previous.access.status === "paired" ? CONNECTING : previous,
      state.phase === "connected" ? { ...state, phase: "connecting", lastFailure: null } : state,
      prepared,
    );
  }
  const paired = previous.access.status === "paired" ? previous.access : undefined;
  switch (state.phase) {
    case "connected": {
      const { scopes, pairable } = Option.match(prepared, {
        onNone: () => ({ scopes: paired?.scopes ?? [], pairable: paired?.pairable ?? true }),
        onSome: (connection) => connection,
      });
      return {
        access:
          paired !== undefined && sameScopes(paired.scopes, scopes) && paired.pairable === pairable
            ? paired
            : { status: "paired", scopes, pairable },
        connection: "connected",
      };
    }
    case "blocked":
      // The client registers the new environment; until it answers, this is a reconnect.
      if (state.lastFailure?._tag === "ConnectionEnvironmentChangedError") {
        return paired !== undefined ? { access: paired, connection: "reconnecting" } : CONNECTING;
      }
      return {
        access:
          state.lastFailure?._tag === "ConnectionIncompatibleError"
            ? { status: "incompatible" }
            : {
                status: "unpaired",
                pairable:
                  state.lastFailure?._tag === "ConnectionUnpairedError"
                    ? state.lastFailure.pairable
                    : true,
              },
        connection: "connecting",
      };
    case "connecting":
    case "backoff":
      // Keeping the last answer during a reconnect keeps the app and its data on screen.
      if (paired !== undefined) return { access: paired, connection: "reconnecting" };
      // A check after a retry or wakeup keeps its screen until the server answers otherwise.
      if (
        state.phase === "connecting" &&
        state.lastFailure === null &&
        (previous.access.status === "unpaired" || previous.access.status === "incompatible")
      ) {
        return previous;
      }
      return state.lastFailure === null ? CONNECTING : UNREACHABLE;
  }
};

class PairingError extends Schema.TaggedError<PairingError>()("PairingError", {
  message: Schema.String,
}) {}

/** Exchanges a pairing token for a session cookie. A refusal carries the server's reason. */
export const pairWithToken = Effect.fn("Toolspell.pair")(function* (
  httpBaseUrl: string,
  token: string,
) {
  const client = yield* makeEnvironmentHttpApiClient(httpBaseUrl);
  return yield* client.auth.pair({ payload: { token } }).pipe(
    Effect.catchTags({
      // A status the API does not declare, such as 400 for a rejected body. No answer stays as is.
      HttpClientError: (error) =>
        Effect.fail(
          error.response === undefined ? error : new PairingError({ message: "Pairing failed." }),
        ),
    }),
  );
});

/**
 * The client's state, for the primary environment. A view's subscription runs while something
 * reads it, follows the supervisor's sessions, and resumes from its cursor on each one.
 */
export const makeToolspellAtoms = <ER>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | PlatformConnectionSource.PlatformConnectionSource
    | HttpClient.HttpClient,
    ER
  >,
) => {
  /** Set while the primary target has not answered who it is; the loader keeps retrying. */
  const primaryUnreachableAtom = Atom.make(false).pipe(Atom.keepAlive);

  // Untraced: `primaryAtom` runs it once per registration.
  const loadPrimary = Effect.fnUntraced(function* () {
    const atomRegistry = yield* AtomRegistry.AtomRegistry;
    const source = yield* PlatformConnectionSource.PlatformConnectionSource;
    for (let failures = 0; ; failures++) {
      // Only the server's answer is timed: the target may wait for its server to start, as the
      // desktop app's does through a long database upgrade.
      const loaded = yield* source.primary.pipe(
        Effect.flatMap((primary) =>
          loadPrimaryConnectionRegistration(primary).pipe(
            Effect.timeout(EnvironmentSupervisor.CONNECTION_ESTABLISHMENT_TIMEOUT),
          ),
        ),
        Effect.option,
      );
      atomRegistry.set(primaryUnreachableAtom, Option.isNone(loaded));
      if (Option.isSome(loaded)) return loaded.value;
      yield* Effect.sleep(EnvironmentSupervisor.retryDelayMs(failures, yield* Random.next));
    }
  });

  /**
   * The primary environment's id, registered under what its descriptor reports. When another
   * environment answers at the target, it registers that one, and everything keyed by the old id
   * (views and their cursors) starts over.
   */
  const primaryAtom = runtime
    .atom(
      Stream.unwrap(
        Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const register = Effect.gen(function* () {
            const registration = yield* loadPrimary();
            yield* registry.reconcilePlatform([registration]);
            return registration.target.environmentId;
          });
          const replaced = (environmentId: EnvironmentId) =>
            registry.stateChanges(environmentId).pipe(
              Stream.filter(
                (state) => state.lastFailure?._tag === "ConnectionEnvironmentChangedError",
              ),
              Stream.runHead,
              Effect.ignore,
            );
          return Stream.fromEffect(register).pipe(
            Stream.flatMap((environmentId) =>
              Stream.make(environmentId).pipe(
                Stream.concat(Stream.drain(Stream.fromEffect(replaced(environmentId)))),
              ),
            ),
            Stream.forever,
          );
        }),
      ),
    )
    .pipe(Atom.keepAlive);

  /** The supervisor whose session this client signed out of, and that session's generation. */
  const signedOutAtom = Atom.make<{
    readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    readonly generation: number;
  } | null>(null).pipe(Atom.keepAlive);

  const supervisorViews = (initial: ConnectionView, signedOut: Atom.Type<typeof signedOutAtom>) =>
    EnvironmentSupervisor.EnvironmentSupervisor.pipe(
      Effect.map((supervisor) =>
        SubscriptionRef.changes(supervisor.state).pipe(
          Stream.mapEffect((state) =>
            SubscriptionRef.get(supervisor.prepared).pipe(
              Effect.map((prepared) => [state, prepared] as const),
            ),
          ),
          Stream.mapAccum(
            () => initial,
            (previous, [state, prepared]) => {
              const next = presentConnection(
                previous,
                state,
                prepared,
                signedOut?.supervisor === supervisor ? signedOut.generation : undefined,
              );
              return [next, [next]] as const;
            },
          ),
        ),
      ),
      Stream.unwrap,
    );

  const connectionViewAtom = runtime
    .atom((get) => {
      const signedOut = get(signedOutAtom);
      return Stream.unwrap(
        Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const environmentId = yield* get.result(primaryAtom);
          // A replaced environment's view carries over, so its app stays on screen meanwhile.
          const previous = get.self<AsyncResult.AsyncResult<ConnectionView, unknown>>().pipe(
            Option.flatMap(AsyncResult.value),
            Option.getOrElse(() => CONNECTING),
          );
          return registry.runStream(environmentId, supervisorViews(previous, signedOut));
        }),
      ).pipe(Stream.orElseSucceed(() => UNREACHABLE));
    })
    .pipe(Atom.keepAlive);

  const currentViewAtom = Atom.make((get) =>
    Option.getOrElse(AsyncResult.value(get(connectionViewAtom)), () =>
      get(primaryUnreachableAtom) ? UNREACHABLE : CONNECTING,
    ),
  );
  const accessAtom = Atom.make((get) => get(currentViewAtom).access);
  const connectionAtom = Atom.make((get) => get(currentViewAtom).connection);

  /** Whether this session may call a method, from the server's scope table. It only hides UI. */
  const permissionAtom = Atom.family((method: RpcMethod) =>
    Atom.make((get) => {
      const access = get(accessAtom);
      return access.status === "paired" && canCall(access.scopes, method);
    }),
  );

  /** Starts the next attempt now, or asks the primary environment who it is again. */
  const retryAtom = runtime.fn(
    Effect.fn("Toolspell.retry")(function* (_: void, get: Atom.FnContext) {
      const primary = get(primaryAtom);
      if (!AsyncResult.isSuccess(primary)) {
        get.refresh(primaryAtom);
        return;
      }
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      yield* registry.retryNow(primary.value);
    }),
  );

  // A call never waits for the primary environment, as it never waits for a session: it fails at
  // once and the caller retries. Untraced: each caller's own span covers it.
  const inPrimary = Effect.fnUntraced(function* <A, E>(
    get: Atom.FnContext,
    request: (
      client: RpcProtocolClient,
    ) => Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
  ) {
    const primary = get(primaryAtom);
    if (!AsyncResult.isSuccess(primary)) return yield* new EnvironmentRpcUnavailableError({});
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(primary.value, Effect.flatMap(currentClient(), request));
  });

  const followPrimary = <A, E, PE>(
    primary: Effect.Effect<EnvironmentId, PE>,
    open: (client: RpcProtocolClient) => Stream.Stream<A, E>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const environmentId = yield* primary;
        return registry.runStream(
          environmentId,
          followSessions((client) => open(client).pipe(resubscribeOnTransientFailure)),
        );
      }),
    );

  const liveView = <View, Item, E>(
    initial: View,
    open: (client: RpcProtocolClient, cursor: EventSequence | undefined) => Stream.Stream<Item, E>,
    apply: (view: View, item: Item) => View,
    cursorOf: (view: View) => EventSequence | undefined,
  ) =>
    runtime.atom((get) => {
      let view = initial;
      return followPrimary(get.result(primaryAtom), (client) =>
        Stream.suspend(() => open(client, cursorOf(view))),
      ).pipe(
        Stream.map((item) => {
          view = apply(view, item);
          return view;
        }),
        // A replay that changes nothing keeps the view, so readers do not re-render.
        Stream.changesWith((previous, next) => previous === next),
      );
    });

  const workspacesAtom = liveView(
    emptyWorkspacesView,
    (client, afterSequence) =>
      client("workspaces.subscribe", afterSequence === undefined ? {} : { afterSequence }),
    applyWorkspacesItem,
    (view: WorkspacesView) => view.sequence,
  );

  /**
   * Job progress is not in the event log; it streams beside the jobs view, opened after the
   * view's first item so its first frame lands on the snapshot. A server without it leaves the
   * view without live progress.
   */
  const withJobProgress = <E>(
    client: RpcProtocolClient,
    workspaceId: WorkspaceId,
    items: Stream.Stream<JobsStreamItem, E>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const progress = Stream.fromEffect(Deferred.await(ready)).pipe(
          Stream.flatMap(() => client("jobs.subscribeProgress", { workspaceId })),
          Stream.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Stream.failCause(cause) : Stream.empty,
          ),
        );
        return Stream.merge(
          items.pipe(Stream.tap(() => Deferred.succeed(ready, undefined))),
          progress,
        );
      }),
    );

  const jobsAtom = Atom.family((workspaceId: WorkspaceId) =>
    liveView(
      emptyJobsView(workspaceId),
      (client, afterSequence) =>
        withJobProgress(
          client,
          workspaceId,
          client(
            "jobs.subscribe",
            afterSequence === undefined ? { workspaceId } : { workspaceId, afterSequence },
          ),
        ),
      applyJobsItem,
      (view: JobsView) => view.sequence,
    ),
  );

  /** Loaded again on each session, so it is current after a reconnect. */
  const sessionsAtom = runtime.atom((get) =>
    followPrimary(get.result(primaryAtom), (client) =>
      Stream.fromEffect(client("auth.listSessions", undefined)),
    ),
  );

  const dispatchAtom = runtime.fn(
    Effect.fn("Toolspell.dispatch")(function* (command: ClientCommand, get: Atom.FnContext) {
      return yield* inPrimary(get, (client) => client("commands.dispatch", command));
    }),
  );

  const createPairingGrantAtom = runtime.fn(
    Effect.fn("Toolspell.createPairingGrant")(function* (
      scopes: ReadonlyArray<AuthScope>,
      get: Atom.FnContext,
    ) {
      return yield* inPrimary(get, (client) => client("auth.createPairingGrant", { scopes }));
    }),
  );

  const revokeSessionAtom = runtime.fn(
    Effect.fn("Toolspell.revokeSession")(function* (sessionId: AuthSessionId, get: Atom.FnContext) {
      yield* inPrimary(get, (client) => client("auth.revokeSession", { sessionId }));
      const registry = yield* AtomRegistry.AtomRegistry;
      registry.refresh(sessionsAtom);
    }),
  );

  /** Ends this client's own session. The server closes its socket, and the pairing screen follows. */
  const signOutAtom = runtime.fn(
    Effect.fn("Toolspell.signOut")(function* (_: void, get: Atom.FnContext) {
      yield* inPrimary(get, (client) =>
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const { generation } = yield* SubscriptionRef.get(supervisor.state);
          // The server ends the session and then its socket, which can drop the answer.
          yield* client("auth.signOut", undefined).pipe(
            Effect.catchCauseIf(Cause.hasInterruptsOnly, () => Effect.void),
          );
          get.set(signedOutAtom, { supervisor, generation });
        }),
      );
    }),
  );

  /** Pairs this browser with the primary environment; run it before anything connects. */
  const pairAtom = runtime.fn(
    Effect.fn("Toolspell.pairPrimary")(function* (token: string) {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      const primary = yield* source.primary;
      return yield* pairWithToken(primary.httpBaseUrl, token);
    }),
  );

  return {
    accessAtom,
    permissionAtom,
    connectionAtom,
    retryAtom,
    workspacesAtom,
    jobsAtom,
    sessionsAtom,
    dispatchAtom,
    createPairingGrantAtom,
    revokeSessionAtom,
    signOutAtom,
    pairAtom,
  };
};

export type ToolspellAtoms = ReturnType<typeof makeToolspellAtoms<never>>;
