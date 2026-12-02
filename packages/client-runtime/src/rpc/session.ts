// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/session.ts.
import { joinSocketFrameParts } from "@toolspell/shared/socketFrameParts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { ServerInfo } from "@toolspell/contracts";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import {
  ConnectionIncompatibleError,
  ConnectionTransientError,
  type PreparedConnection,
} from "../connection/model.ts";
import { isProtocolDefect } from "../errors/transport.ts";
import { makeRpcProtocolClient, PING_TIMEOUT, type RpcProtocolClient } from "./protocol.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";
// How the JSON serialization writes the server's answer to a ping.
const PONG_FRAME = '{"_tag":"Pong"}';

/** An answer this client cannot decode is incompatible: every reconnect would get the same. */
type SessionProbeError = ConnectionTransientError | ConnectionIncompatibleError;

const sameScopeSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.every((scope) => b.includes(scope)) && b.every((scope) => a.includes(scope));

/** One socket. It never reopens: the supervisor replaces the whole session instead. */
export interface RpcSession {
  readonly client: RpcProtocolClient;
  /** Succeeds once the server answered a request on this socket. */
  readonly ready: Effect.Effect<void, SessionProbeError>;
  /** Asks the server for a fresh answer, to tell a live socket from one that died unseen. */
  readonly probe: Effect.Effect<void, SessionProbeError>;
  /** Frames received so far: proof the socket is alive that needs no reply. */
  readonly inboundFrames: Effect.Effect<number>;
  /**
   * Frames received so far other than a bare Pong: proof the socket still delivers answers, not
   * just keepalives.
   */
  readonly inboundDataFrames: Effect.Effect<number>;
  /** Whether a request went out after the last frame came in. */
  readonly awaitingReply: Effect.Effect<boolean>;
  /** Fails when the socket closes. */
  readonly closed: Effect.Effect<never, ConnectionTransientError>;
}

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
    ) => Effect.Effect<RpcSession, ConnectionTransientError, Scope.Scope>;
  }
>()("@toolspell/client-runtime/rpc/session/RpcSessionFactory") {}

const make = Effect.gen(function* () {
  const webSocketConstructor = yield* Socket.WebSocketConstructor;

  const connect = Effect.fn("RpcSessionFactory.connect")(function* (
    connection: PreparedConnection,
  ) {
    const { environmentId } = connection;
    const disconnected = yield* Deferred.make<never, ConnectionTransientError>();
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Effect.void,
      onDisconnect: Deferred.fail(
        disconnected,
        new ConnectionTransientError({ environmentId, reason: "transport" }),
      ).pipe(Effect.asVoid),
    });
    // The socket never reopens, so every frame counted here came from this session's one socket.
    // Counted below the frame-part join: each part of a split frame proves the socket alive.
    let inboundFrames = 0;
    let inboundDataFrames = 0;
    let awaitingReply = false;
    const countingWebSocketConstructor: typeof webSocketConstructor = (url, options) => {
      const socket = webSocketConstructor(url, options);
      socket.addEventListener("message", (event) => {
        inboundFrames += 1;
        if (event.data !== PONG_FRAME) inboundDataFrames += 1;
        awaitingReply = false;
      });
      return socket;
    };
    const layerProtocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        pingTimeout: PING_TIMEOUT,
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }).pipe(
        // Teardown sends an interrupt per open stream; one written to a closed socket would wait
        // out the client's interrupt timeout first.
        Effect.map((protocol) =>
          RpcClient.Protocol.of({
            ...protocol,
            // Untraced: it runs for every message.
            send: Effect.fnUntraced(function* (clientId, request, transferables) {
              if (request._tag === "Request") awaitingReply = true;
              else if (Deferred.isDoneUnsafe(disconnected)) return;
              return yield* protocol.send(clientId, request, transferables);
            }),
          }),
        ),
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.effect(
            Socket.Socket,
            Effect.map(Effect.service(Socket.Socket), joinSocketFrameParts),
          ).pipe(
            Layer.provide(
              Socket.layerWebSocket(connection.socketUrl, { openTimeout: SOCKET_OPEN_TIMEOUT }),
            ),
            Layer.provide(Layer.succeed(Socket.WebSocketConstructor, countingWebSocketConstructor)),
          ),
          RpcSerialization.layerJson,
          Layer.succeed(RpcClient.ConnectionHooks, hooks),
        ),
      ),
    );
    const protocol = yield* Layer.build(layerProtocol);
    const client = yield* makeRpcProtocolClient.pipe(Effect.provide(protocol));
    const unreadable = () => new ConnectionIncompatibleError({ environmentId });
    // The socket must serve the environment and session the HTTP check saw: another tab can swap
    // the shared cookie, and a server can be replaced, in between. The retry prepares again, and
    // its descriptor check says what changed.
    const confirm = (info: ServerInfo) =>
      info.environmentId === environmentId && sameScopeSet(info.scopes, connection.scopes)
        ? Effect.void
        : Effect.fail(new ConnectionTransientError({ environmentId, reason: "transport" }));
    // A frame that does not parse fails the call; a reply whose value does not match its schema
    // dies with the decode error.
    const probe = client("server.getInfo", undefined).pipe(
      Effect.mapError((cause) =>
        isProtocolDefect(cause)
          ? unreadable()
          : new ConnectionTransientError({ environmentId, reason: "transport", cause }),
      ),
      Effect.catchDefect((defect) =>
        Schema.isSchemaError(defect) ? Effect.fail(unreadable()) : Effect.die(defect),
      ),
      Effect.flatMap(confirm),
    );
    return {
      client,
      ready: probe,
      probe,
      inboundFrames: Effect.sync(() => inboundFrames),
      inboundDataFrames: Effect.sync(() => inboundDataFrames),
      awaitingReply: Effect.sync(() => awaitingReply),
      closed: Deferred.await(disconnected),
    } satisfies RpcSession;
  });

  return RpcSessionFactory.of({ connect });
});

export const layer = Layer.effect(RpcSessionFactory, make);
