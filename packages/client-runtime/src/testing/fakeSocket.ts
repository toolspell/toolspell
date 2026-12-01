// Adapted from T3 Code (MIT): apps/web/test/fakeEnvironment.ts.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

type Listener = (event: Socket.WebSocketEvent) => void;
type EventType = "open" | "message" | "error" | "close";

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** The client's end of one fake socket, shaped like a browser `WebSocket`. */
export class FakeWebSocket implements Socket.WebSocketLike {
  readyState = CONNECTING;
  binaryType = "blob";
  private readonly listeners = new Map<EventType, Set<Listener>>();
  /** Set by the server end once it accepts the socket. */
  onSend: ((data: string | Uint8Array) => void) | undefined;
  onClientClose: ((code: number) => void) | undefined;

  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: EventType, listener: Listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: EventType, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  // A browser drops what a closed socket is asked to send.
  send(data: string | Uint8Array<ArrayBuffer>) {
    if (this.readyState === OPEN) this.onSend?.(data);
  }

  close(code = 1000) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.onClientClose?.(code);
    this.dispatch("close", { code });
  }

  open() {
    this.readyState = OPEN;
    this.dispatch("open", {});
  }

  receive(data: string | Uint8Array) {
    if (this.readyState === OPEN) this.dispatch("message", { data });
  }

  /** The server closed the socket, or refused the upgrade, which a browser reports as 1006. */
  closeFromServer(code: number) {
    if (this.readyState === CLOSED) return;
    const refused = this.readyState === CONNECTING;
    this.readyState = CLOSED;
    if (refused) this.dispatch("error", {});
    this.dispatch("close", { code: refused ? 1006 : code });
  }

  private dispatch(type: EventType, event: Omit<Socket.WebSocketEvent, "type">) {
    for (const listener of this.listeners.get(type) ?? []) listener({ type, ...event });
  }
}

/**
 * Accepts a fake socket and serves it with `serve`, an RPC server on the socket's protocol, through
 * the same JSON framing a real socket carries. Closing `scope` closes the socket from the server.
 * `outbound` may rewrite each frame on its way to the client.
 */
export const serveRpcSocket = Effect.fnUntraced(function* (
  socket: FakeWebSocket,
  serve: (protocol: RpcServer.Protocol["Service"]) => Effect.Effect<never>,
  scope: Scope.Closeable,
  outbound: (frame: string | Uint8Array) => string | Uint8Array = (frame) => frame,
) {
  const context = yield* Effect.context<never>();
  const inbound = yield* Queue.unbounded<string | Uint8Array, Socket.SocketError>();
  const closed = (code: number) =>
    new Socket.SocketError({ reason: new Socket.SocketCloseError({ code }) });
  const write = (chunk: string | Uint8Array | Socket.CloseEvent) =>
    Effect.sync(() => {
      if (Socket.isCloseEvent(chunk)) socket.closeFromServer(chunk.code);
      else socket.receive(outbound(chunk));
    });
  const serverSocket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.takeAll(inbound),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write,
      writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
    }),
  });
  socket.onSend = (data) => Queue.offerUnsafe(inbound, data);
  socket.onClientClose = (code) => {
    Queue.failCauseUnsafe(inbound, Cause.fail(closed(code)));
    Effect.runForkWith(context)(Scope.close(scope, Exit.void));
  };
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      socket.closeFromServer(1000);
      Queue.failCauseUnsafe(inbound, Cause.fail(closed(1000)));
    }),
  );

  const server = SocketServer.SocketServer.of({
    address: NetAddress.unixPathAddress("fake-environment"),
    run: (handler) => handler(serverSocket).pipe(Effect.ignore, Effect.andThen(Effect.never)),
  });
  const protocol = yield* RpcServer.makeProtocolSocketServer.pipe(
    Effect.provideService(SocketServer.SocketServer, server),
    Effect.provide(RpcSerialization.layerJson),
    Scope.provide(scope),
  );
  yield* serve(protocol).pipe(Effect.forkIn(scope));
  socket.open();
});
