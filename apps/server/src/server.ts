import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { ALL_AUTH_SCOPES, WS_TICKET_QUERY_PARAM } from "@toolspell/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { FetchHttpClient, HttpRouter, HttpServer, UrlParams } from "effect/http";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { ServerConfig } from "./config.ts";
import * as EffectOutbox from "./core/EffectOutbox.ts";
import * as EffectWorker from "./core/EffectWorker.ts";
import * as EventSink from "./core/EventSink.ts";
import * as JobProgressHub from "./core/JobProgressHub.ts";
import * as Orchestrator from "./core/Orchestrator.ts";
import * as ProjectionStore from "./core/ProjectionStore.ts";
import * as Subscriptions from "./core/Subscriptions.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Http from "./http.ts";
import {
  createGuardedServer,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as Observability from "./observability/Observability.ts";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as HomeLock from "./persistence/HomeLock.ts";
import * as RuntimeState from "./persistence/RuntimeState.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import type { Runner } from "./runners/Runner.ts";
import * as Ws from "./ws.ts";

/** Auth with its stores and these secrets, on storage provided by the caller. */
const layerEnvironmentAuthWith = <E, R>(
  secrets: Layer.Layer<ServerSecretStore.ServerSecretStore, E, R>,
) => EnvironmentAuth.layer.pipe(Layer.provideMerge(secrets), Layer.provide(NodeCrypto.layer));

const layerEnvironmentAuth = layerEnvironmentAuthWith(ServerSecretStore.layer);

/**
 * Builds `layer` inside a span `server.startup.<phase>`. A loop the layer forks for the server's
 * lifetime must drop that span as its parent, or every trace it starts would join startup's.
 */
const startupPhase =
  (phase: string) =>
  <A, E, R>(layer: Layer.Layer<A, E, R>) =>
    Layer.fromBuild((memoMap, scope) =>
      Layer.buildWithMemoMap(layer, memoMap, scope).pipe(
        // Attributes, not annotations: annotations would follow the forked loops for good.
        Effect.withSpan(`server.startup.${phase}`, { attributes: { "startup.phase": phase } }),
      ),
    );

/** Every server service, given a runner. Requires ServerConfig plus platform services. */
export const layerServices = <E, R>(runner: Layer.Layer<Runner, E, R>) => {
  const storage = EffectOutbox.layer.pipe(
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(Sqlite.layer),
    startupPhase("storage"),
  );
  const events = Layer.provideMerge(EventSink.layer.pipe(startupPhase("events")), storage);
  const orchestrator = Layer.provideMerge(
    Layer.mergeAll(Orchestrator.layer, JobProgressHub.layer),
    events,
  );
  return Layer.mergeAll(
    // Recovers the jobs a previous run left running before it takes new work.
    EffectWorker.layer.pipe(Layer.provide(runner), startupPhase("worker")),
    Subscriptions.layer,
    ServerEnvironment.layer.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerEnvironmentAuth),
      startupPhase("auth"),
    ),
  ).pipe(Layer.provideMerge(orchestrator));
};

// Without a launcher that signs itself in, print a fresh admin link: whoever started the
// server on this machine is its owner. Other devices pair from Settings.
export const layerStartupAccess = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const policy = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
    if (Option.isSome(config.bootstrapToken) || Option.isSome(config.bootstrapSecret)) return;
    if (!EnvironmentAuthPolicy.acceptsPairingLinks(yield* policy.getDescriptor)) return;
    const grant = yield* auth.createPairingGrant({
      scopes: ALL_AUTH_SCOPES,
      subject: EnvironmentAuth.AUTH_SUBJECTS.startup,
    });
    yield* Console.log(`pairingUrl: ${config.webOrigin}/pair#token=${grant.token}`);
  }),
).pipe(startupPhase("access"));

// Request spans record the URL; a socket ticket in its query must not outlive the socket there.
const layerRedactedUrlParams = Layer.succeed(UrlParams.CurrentRedactedNames, [
  ...UrlParams.CurrentRedactedNames.defaultValue(),
  WS_TICKET_QUERY_PARAM,
]);

/**
 * The listener, which answers 503 until the routes attach: while the database migrates, a page
 * with the migration's progress. Exposes `HttpServer`, so a test can read a port 0 address.
 */
const layerListener = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const migration = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    return NodeHttpServer.layer(
      () =>
        rejectRequestsUntilServing(keepIdleConnections(createGuardedServer()), () =>
          Ref.getUnsafe(migration.current),
        ),
      {
        port: config.port,
        host: config.host,
        // Shutdown sends each WebSocket a close frame at once. Waiting for peers to answer,
        // and for keep-alive connections, takes up to 20 s; the desktop app kills the server
        // at 5 s.
        gracefulShutdownTimeout: 0,
        websocket: {
          // `ws` allows 100 MiB per message by default; clients only send small JSON requests.
          maxPayload: Http.MAX_REQUEST_BYTES,
          // Context takeover stays on (the `ws` default), so the window is shared across
          // frames and even small frames compress well; `ws` honors no size threshold then.
          perMessageDeflate: true,
        },
      },
    );
  }),
);

// Never inside a startup phase: request spans take the parent the routes were built under.
const layerRoutes = HttpRouter.serve(Layer.mergeAll(Http.routes, Ws.route)).pipe(
  Layer.provide(Layer.mergeAll(layerRedactedUrlParams, Http.layerUntracedRequests)),
);

/** Routes on a listener, for tests that provide the services first. */
export const layerHttpServer = layerRoutes.pipe(
  Layer.provideMerge(layerListener),
  Layer.provide(DatabaseMigrationProgress.layer),
);

/** Storage and auth only, for CLI commands that work on a home while no server runs. */
export const layerAuth = layerEnvironmentAuth.pipe(Layer.provideMerge(Sqlite.layer));

/**
 * Storage and auth for CLI commands beside a running server, which never create its key or
 * change its schema.
 */
export const layerAuthBesideServer = layerEnvironmentAuthWith(ServerSecretStore.layerExisting).pipe(
  Layer.provideMerge(Sqlite.layerBesideServer),
);

/**
 * Tells a launcher which origin to load, once the listener serves requests with the launcher's
 * credential accepted. Before that, a load could reach another process that took the port.
 */
const layerAnnounce = (announceReady: (origin: string) => Effect.Effect<void>) =>
  Layer.effectDiscard(HttpServer.addressFormattedWith(announceReady)).pipe(
    startupPhase("ready"),
    Layer.provideMerge(Layer.mergeAll(layerStartupAccess, layerRoutes)),
  );

export const layerServing = (announceReady: (origin: string) => Effect.Effect<void>) =>
  layerAnnounce(announceReady).pipe(
    Layer.provideMerge(layerListener),
    Layer.provide(DatabaseMigrationProgress.layer),
  );

export const layer = <E, R>(
  runner: Layer.Layer<Runner, E, R>,
  announceReady: (origin: string) => Effect.Effect<void> = () => Effect.void,
) =>
  layerAnnounce(announceReady).pipe(
    Layer.merge(
      Layer.mergeAll(
        RuntimeState.layer.pipe(startupPhase("runtime-state")),
        DatabaseStorage.layer,
        EventLoopMonitor.layer,
      ),
    ),
    Layer.provideMerge(layerServices(runner)),
    // Listens before storage opens, so a request during a migration gets its progress, not a hang.
    Layer.provideMerge(layerListener.pipe(startupPhase("listen"))),
    Layer.provide(DatabaseMigrationProgress.layer),
    // Tracer and loggers first, so every phase above is traced and logged at the set level.
    Layer.provide(Observability.layer.pipe(Layer.provide(FetchHttpClient.layer))),
    // Taken before anything else, so a second server fails before touching shared state.
    Layer.provide(HomeLock.layer),
  );
