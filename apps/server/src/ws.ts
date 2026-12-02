// Socket keepalive and frame parts adapted from T3 Code (MIT):
// apps/server/src/socketHeartbeat.ts and apps/server/src/ws.ts.
import {
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  ToolspellRpcs,
  WS_PATH,
  WS_TICKET_QUERY_PARAM,
} from "@toolspell/contracts";
import {
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@toolspell/shared/socketFrameParts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { isSameOriginRequest } from "./auth/http.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import { ServerConfig } from "./config.ts";
import { EffectOutbox } from "./core/EffectOutbox.ts";
import { JobProgressHub } from "./core/JobProgressHub.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { Orchestrator } from "./core/Orchestrator.ts";
import { Subscriptions } from "./core/Subscriptions.ts";
import * as DefectReporter from "./observability/DefectReporter.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";

const ServerRpcs = ToolspellRpcs.middleware(RpcInstrumentation.RpcInstrumentation);

// Storage failures are defects here: the reporter logs each once with its cause in the request's
// span, and the contracts' defect schema sends the client a generic error.
const handlersFor = (session: EnvironmentAuth.AuthenticatedSession) =>
  ServerRpcs.toLayer(
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const orchestrator = yield* Orchestrator;
      const subscriptions = yield* Subscriptions;
      const progress = yield* JobProgressHub;
      const outbox = yield* EffectOutbox;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const { environmentId } = yield* ServerEnvironment.ServerEnvironment;
      return ServerRpcs.of({
        "server.getInfo": () =>
          Effect.succeed({
            environmentId,
            version: config.version,
            protocolVersion: PROTOCOL_VERSION,
            scopes: session.scopes,
          }),
        "commands.dispatch": (command) =>
          orchestrator.dispatch(command).pipe(Effect.catchTags({ SqlError: Effect.die })),
        "workspaces.subscribe": ({ afterSequence }) =>
          subscriptions.workspaces(afterSequence).pipe(Stream.catchTags({ SqlError: Stream.die })),
        "jobs.subscribe": ({ workspaceId, afterSequence }) =>
          subscriptions
            .jobs(workspaceId, afterSequence)
            .pipe(Stream.catchTags({ SqlError: Stream.die })),
        "jobs.subscribeProgress": ({ workspaceId }) => progress.subscribe(workspaceId),
        "outbox.listFailed": () => outbox.listFailed.pipe(Effect.orDie),
        "outbox.retry": ({ id }) =>
          outbox.retryFailed(id).pipe(Effect.catchTags({ SqlError: Effect.die })),
        "outbox.discard": ({ id }) => outbox.discardFailed(id).pipe(Effect.orDie),
        // A device can hand out at most the permissions it has itself.
        "auth.createPairingGrant": ({ scopes }) =>
          auth
            .createPairingGrant({
              scopes: scopes.filter((scope) => session.scopes.includes(scope)),
              subject: EnvironmentAuth.AUTH_SUBJECTS.pairingLink,
            })
            .pipe(Effect.catchTags({ SqlError: Effect.die })),
        "auth.listSessions": () => auth.listClientSessions(session.id).pipe(Effect.orDie),
        "auth.revokeSession": ({ sessionId }) =>
          auth.revokeSession(sessionId).pipe(Effect.asVoid, Effect.orDie),
        "auth.signOut": () => auth.revokeSession(session.id).pipe(Effect.asVoid, Effect.orDie),
      });
    }),
  ).pipe(
    // Reporters in the handlers' context see the defects of requests, not the whole server's.
    Layer.provide(DefectReporter.layer),
  );

// By default a defect also goes out as a socket-level frame that ends every pending request.
// `RpcInstrumentation` traces each call as its own root span instead of the server's tracing.
export const RPC_SERVER_OPTIONS = { disableTracing: true, disableFatalDefects: true } as const;

const incompatibleProtocol = HttpServerResponse.jsonUnsafe(
  {
    message: `Update this client: the server speaks protocol ${PROTOCOL_VERSION}.`,
    protocolVersion: PROTOCOL_VERSION,
  },
  { status: 426 },
);

// A proxy closes a socket after about 60 s without bytes from the server (nginx, AWS ALB), and a
// hidden tab or a sleeping machine stops the client's pings.
export const KEEPALIVE_INTERVAL = Duration.seconds(20);
// The RPC client counts a frame that decodes to a message as a sign of life and drops a pong it
// did not ask for.
const KEEPALIVE_FRAME = JSON.stringify(RpcMessage.constPong);

const keepAlive = (socket: Socket.Socket) =>
  Socket.make({
    reader: socket.reader,
    writer: Effect.tap(socket.writer, (writer) =>
      writer
        .write(KEEPALIVE_FRAME)
        .pipe(Effect.delay(KEEPALIVE_INTERVAL), Effect.forever, Effect.ignore, Effect.forkScoped),
    ),
  });

export const route = HttpRouter.add(
  "GET",
  WS_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://localhost");
    if (url.searchParams.get(PROTOCOL_QUERY_PARAM) !== String(PROTOCOL_VERSION)) {
      return incompatibleProtocol;
    }
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const ticket = url.searchParams.get(WS_TICKET_QUERY_PARAM);
    // A ticket is no ambient credential, so a client on any origin may use the one it minted.
    if (ticket === null && !(yield* isSameOriginRequest(request))) {
      return HttpServerResponse.jsonUnsafe(
        { message: "Requests from other origins are not allowed." },
        { status: 403 },
      );
    }
    const awaitInvalidation = yield* auth.watchInvalidations;
    const session = yield* (
      ticket === null
        ? auth.authenticateRequest(request)
        : auth.authenticateWebSocketTicket(ticket, "rpc")
    ).pipe(
      Effect.asSome,
      Effect.catchTags({
        MissingSessionCredentialError: () => Effect.succeedNone,
        SessionCredentialInvalidError: () => Effect.succeedNone,
        SqlError: Effect.die,
      }),
    );
    if (Option.isNone(session)) {
      return HttpServerResponse.jsonUnsafe({ message: "Pair this device first." }, { status: 401 });
    }
    const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
    yield* RpcServer.make(ServerRpcs, RPC_SERVER_OPTIONS).pipe(
      Effect.provideService(RpcServer.Protocol, protocol),
      Effect.provide(
        Layer.mergeAll(
          handlersFor(session.value),
          RpcAuthorization.layer(session.value),
          RpcInstrumentation.layer,
        ),
      ),
      Effect.forkScoped,
    );
    const splitFrames = url.searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM);
    // The RPC server upgrades the request itself, so its socket is wrapped through the request.
    const keptAlive = httpEffect.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        Object.create(request, {
          upgrade: {
            value: Effect.map(request.upgrade, (socket) =>
              keepAlive(splitFrames ? splitLargeSocketFrames(socket) : socket),
            ),
          },
        }),
      ),
    );
    // Revoking the session, or its expiry, closes its open sockets too, not only future ones.
    return yield* Effect.raceFirst(
      keptAlive,
      awaitInvalidation(session.value).pipe(Effect.as(HttpServerResponse.empty())),
    );
  }).pipe(Effect.provide(RpcSerialization.layerJson)),
);
