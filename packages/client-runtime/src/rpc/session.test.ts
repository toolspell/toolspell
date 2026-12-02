// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/session.test.ts.
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PROTOCOL_VERSION } from "@toolspell/contracts";
import {
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitSocketFrame,
} from "@toolspell/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { CookieCredential } from "../authorization/credential.ts";
import {
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "../connection/model.ts";
import { socketUrl } from "../connection/resolver.ts";
import { makeFakeEnvironment, type FakeEnvironmentOptions } from "../testing/fakeEnvironment.ts";
import { FakeWebSocket } from "../testing/fakeSocket.ts";
import * as RpcSession from "./session.ts";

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
  socketUrl: socketUrl(target.wsBaseUrl),
  scopes: ["read"],
  pairable: true,
  serverVersion: "0.0.0-test",
  target,
};

interface SentMessage {
  readonly _tag: string;
  readonly id: string;
}

/** A session on one open fake socket that the test answers by hand. */
const connectToFakeSocket = Effect.fnUntraced(function* () {
  const sockets = yield* Queue.unbounded<FakeWebSocket>();
  const requests = yield* Queue.unbounded<SentMessage>();
  const pings = yield* Queue.unbounded<SentMessage>();
  const factory = yield* RpcSession.RpcSessionFactory.pipe(
    Effect.provide(
      RpcSession.layer.pipe(
        Layer.provide(
          Layer.succeed(Socket.WebSocketConstructor, (url) => {
            const socket = new FakeWebSocket(url);
            socket.onSend = (data) => {
              const message: SentMessage = JSON.parse(String(data));
              if (message._tag === "Request") Queue.offerUnsafe(requests, message);
              if (message._tag === "Ping") Queue.offerUnsafe(pings, message);
            };
            Queue.offerUnsafe(sockets, socket);
            return socket as unknown as globalThis.WebSocket;
          }),
        ),
      ),
    ),
  );
  const session = yield* factory.connect(prepared);
  const socket = yield* Queue.take(sockets);
  socket.open();
  return { session, socket, requests, pings };
});

const infoReply = (requestId: string, version = "0.0.0-test") =>
  JSON.stringify({
    _tag: "Exit",
    requestId,
    exit: {
      _tag: "Success",
      value: { environmentId, version, protocolVersion: PROTOCOL_VERSION, scopes: ["read"] },
    },
  });

const connectReady = Effect.fnUntraced(function* () {
  const connected = yield* connectToFakeSocket();
  const ready = yield* Effect.forkChild(connected.session.ready);
  connected.socket.receive(infoReply((yield* Queue.take(connected.requests)).id));
  yield* Fiber.join(ready);
  return connected;
});

describe("RpcSessionFactory", () => {
  it.effect("gets ready while a large answer arrives in parts at 4000 bytes per second", () =>
    Effect.gen(function* () {
      const { session, socket, requests } = yield* connectToFakeSocket();
      const ready = yield* Effect.forkChild(session.ready);
      const request = yield* Queue.take(requests);

      // Multi-byte text, so parts are sized in UTF-8 bytes and never split a surrogate pair.
      const frame = infoReply(request.id, "é€😀x".repeat(32 * 1024));
      // Like the server: parts only for a client that asked for them. Whole, the frame takes
      // longer to arrive than the ping timeout allows.
      const parts = new URL(socket.url).searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM)
        ? splitSocketFrame(frame)
        : [frame];
      assert.isAbove(parts.length, 1);
      const before = yield* session.inboundFrames;
      const dataBefore = yield* session.inboundDataFrames;
      for (const part of parts) {
        const arrivesAfterMs = (new TextEncoder().encode(part).byteLength / 4000) * 1000;
        // The supervisor checks an unanswered request every second.
        assert.isBelow(arrivesAfterMs, 1000);
        yield* TestClock.adjust(arrivesAfterMs);
        socket.receive(part);
        assert.isFalse(yield* session.awaitingReply);
      }
      yield* Fiber.join(ready);
      // Each part proves the socket alive, though only the joined frame answers.
      assert.strictEqual((yield* session.inboundFrames) - before, parts.length);
      assert.strictEqual((yield* session.inboundDataFrames) - dataBefore, parts.length);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "counts inbound frames, and data frames apart from bare pongs, and awaits a reply until the next frame",
    () =>
      Effect.gen(function* () {
        const { session, socket, requests, pings } = yield* connectReady();
        assert.isFalse(yield* session.awaitingReply);

        // RpcClient's default ping interval.
        yield* TestClock.adjust("5 seconds");
        yield* Queue.take(pings);
        assert.isFalse(yield* session.awaitingReply);

        const probe = yield* Effect.forkChild(session.probe);
        const request = yield* Queue.take(requests);
        assert.isTrue(yield* session.awaitingReply);

        // A bare Pong proves the socket alive, but not that it delivers answers.
        const before = yield* session.inboundFrames;
        const dataBefore = yield* session.inboundDataFrames;
        socket.receive(JSON.stringify({ _tag: "Pong" }));
        assert.isFalse(yield* session.awaitingReply);
        assert.strictEqual(yield* session.inboundFrames, before + 1);
        assert.strictEqual(yield* session.inboundDataFrames, dataBefore);

        socket.receive(infoReply(request.id));
        yield* Fiber.join(probe);
        assert.strictEqual(yield* session.inboundFrames, before + 2);
        assert.strictEqual(yield* session.inboundDataFrames, dataBefore + 1);
      }).pipe(Effect.scoped),
  );
});

const FAKE_ENVIRONMENT_ID = EnvironmentId.make("environment-fake");

/** What an attempt learned over HTTP and the socket then has to confirm, as `prepared` overrides. */
const withSession = <A, E>(
  options: FakeEnvironmentOptions,
  prepared: Partial<PreparedConnection>,
  use: (session: RpcSession.RpcSession) => Effect.Effect<A, E>,
) => {
  const environment = makeFakeEnvironment(options);
  const target = new PrimaryConnectionTarget({
    environmentId: FAKE_ENVIRONMENT_ID,
    label: "Fake server",
    ...environment.target,
  });
  return Effect.gen(function* () {
    const factory = yield* RpcSession.RpcSessionFactory;
    return yield* use(
      yield* factory.connect({
        environmentId: FAKE_ENVIRONMENT_ID,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: socketUrl(target.wsBaseUrl),
        scopes: options.scopes ?? ["read", "operate", "admin"],
        pairable: true,
        serverVersion: "0.0.0-fake",
        target,
        ...prepared,
      }),
    );
  }).pipe(Effect.provide(RpcSession.layer.pipe(Layer.provide(environment.layer))));
};

const failure = <A>(effect: Effect.Effect<A, ConnectionAttemptError>) =>
  effect.pipe(
    Effect.result,
    Effect.map((result) => (Result.isFailure(result) ? result.failure : undefined)),
  );

describe("RpcSession readiness", () => {
  it.effect("is ready when the socket's session is the one the attempt prepared", () =>
    withSession({ scopes: ["read"] }, { scopes: ["read"] }, (session) =>
      Effect.gen(function* () {
        assert.isUndefined(yield* failure(session.ready));
        assert.isUndefined(yield* failure(session.probe));
      }),
    ),
  );

  // Retried with backoff, not blocked: the next attempt's descriptor check says whether this
  // environment changed (then it registers the new one) or the HTTP and socket routes disagree.
  it.effect("is not ready on another environment than the attempt prepared", () =>
    withSession({}, { environmentId: EnvironmentId.make("environment-before") }, (session) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* failure(session.ready))?._tag, "ConnectionTransientError");
        assert.strictEqual((yield* failure(session.probe))?._tag, "ConnectionTransientError");
      }),
    ),
  );

  it.effect.each([
    { name: "fewer", server: ["read"], prepared: ["read", "operate", "admin"] },
    { name: "more", server: ["read", "operate", "admin"], prepared: ["read"] },
    // As many entries as the prepared scopes, but only one distinct scope.
    {
      name: "fewer distinct",
      server: ["read", "read", "read"],
      prepared: ["read", "operate", "admin"],
    },
  ] as const)("is not ready on a session with $name scopes than prepared", ({ server, prepared }) =>
    withSession({ scopes: server }, { scopes: prepared }, (session) =>
      Effect.gen(function* () {
        // The retry prepares again, with the scopes the server sees now.
        assert.strictEqual((yield* failure(session.ready))?._tag, "ConnectionTransientError");
        assert.strictEqual((yield* failure(session.probe))?._tag, "ConnectionTransientError");
      }),
    ),
  );
});
