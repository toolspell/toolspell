import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { ALL_AUTH_SCOPES, WS_TICKET_QUERY_PARAM } from "@toolspell/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer, UrlParams } from "effect/http";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { ServerConfig } from "./config.ts";
import * as EffectWorker from "./core/EffectWorker.ts";
import * as EventSink from "./core/EventSink.ts";
import * as Orchestrator from "./core/Orchestrator.ts";
import * as ProjectionStore from "./core/ProjectionStore.ts";
import * as Subscriptions from "./core/Subscriptions.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Http from "./http.ts";
import { createGuardedServer } from "./httpResponseErrorGuard.ts";
import * as TraceFile from "./observability/TraceFile.ts";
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

/** Every server service, given a runner. Requires ServerConfig plus platform services. */
export const layerServices = <E, R>(runner: Layer.Layer<Runner, E, R>) => {
  const storage = Layer.provideMerge(ProjectionStore.layer, Sqlite.layer);
  const events = Layer.provideMerge(EventSink.layer, storage);
  const orchestrator = Layer.provideMerge(Orchestrator.layer, events);
  return Layer.mergeAll(
    EffectWorker.layer.pipe(Layer.provide(runner)),
    Subscriptions.layer,
    ServerEnvironment.layer.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerEnvironmentAuth),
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
);

// Request spans record the URL; a socket ticket in its query must not outlive the socket there.
const layerRedactedUrlParams = Layer.succeed(UrlParams.CurrentRedactedNames, [
  ...UrlParams.CurrentRedactedNames.defaultValue(),
  WS_TICKET_QUERY_PARAM,
]);

// Exposes `HttpServer`, so a test can read the address of a server on port 0.
export const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return HttpRouter.serve(Layer.mergeAll(Http.routes, Ws.route)).pipe(
      Layer.provide(layerRedactedUrlParams),
      Layer.provideMerge(
        NodeHttpServer.layer(createGuardedServer, {
          port: config.port,
          host: config.host,
          // Shutdown sends each WebSocket a close frame at once. Waiting for peers to answer, and
          // for keep-alive connections, takes up to 20 s; the desktop app kills the server at 5 s.
          gracefulShutdownTimeout: 0,
          // `ws` allows 100 MiB per message by default; clients only send small JSON requests.
          websocket: { maxPayload: Http.MAX_REQUEST_BYTES },
        }),
      ),
    );
  }),
);

/** Storage and auth only, for CLI commands that work on a home while no server runs. */
export const layerAuth = layerEnvironmentAuth.pipe(Layer.provideMerge(Sqlite.layer));

/** Storage and auth for CLI commands beside a running server, which never create its key. */
export const layerAuthBesideServer = layerEnvironmentAuthWith(ServerSecretStore.layerExisting).pipe(
  Layer.provideMerge(Sqlite.layer),
);

/**
 * Tells a launcher which origin to load, once the listener serves requests with the launcher's
 * credential accepted. Before that, a load could reach another process that took the port.
 */
export const layerServing = (announceReady: (origin: string) => Effect.Effect<void>) =>
  Layer.effectDiscard(HttpServer.addressFormattedWith(announceReady)).pipe(
    Layer.provideMerge(Layer.mergeAll(layerStartupAccess, layerHttpServer)),
  );

export const layer = <E, R>(
  runner: Layer.Layer<Runner, E, R>,
  announceReady: (origin: string) => Effect.Effect<void> = () => Effect.void,
) =>
  layerServing(announceReady).pipe(
    Layer.merge(RuntimeState.layer),
    Layer.provideMerge(layerServices(runner)),
    Layer.provide(TraceFile.layer),
    // Taken before storage opens, so a second server fails before touching shared state.
    Layer.provide(HomeLock.layer),
  );
