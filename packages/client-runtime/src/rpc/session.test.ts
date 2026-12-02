// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/session.test.ts.
import { describe, it } from "@effect/vitest";
import { EnvironmentId, PROTOCOL_VERSION } from "@toolspell/contracts";
import {
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitSocketFrame,
} from "@toolspell/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { CookieCredential } from "../authorization/credential.ts";
import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { socketUrl } from "../connection/resolver.ts";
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

describe("RpcSessionFactory", () => {
  it.effect("gets ready while a large answer arrives in parts at 4000 bytes per second", () =>
    Effect.gen(function* () {
      const sockets = yield* Queue.unbounded<FakeWebSocket>();
      const requests = yield* Queue.unbounded<{ readonly _tag: string; readonly id: string }>();
      const factory = yield* RpcSession.RpcSessionFactory.pipe(
        Effect.provide(
          RpcSession.layer.pipe(
            Layer.provide(
              Layer.succeed(Socket.WebSocketConstructor, (url) => {
                const socket = new FakeWebSocket(url);
                socket.onSend = (data) => {
                  const message = JSON.parse(String(data));
                  if (message._tag === "Request") Queue.offerUnsafe(requests, message);
                };
                Queue.offerUnsafe(sockets, socket);
                return socket as unknown as globalThis.WebSocket;
              }),
            ),
          ),
        ),
      );
      const session = yield* factory.connect(prepared);
      const ready = yield* Effect.forkChild(session.ready);
      const socket = yield* Queue.take(sockets);
      socket.open();
      const request = yield* Queue.take(requests);

      // Multi-byte text, so parts are sized in UTF-8 bytes and never split a surrogate pair.
      const version = "é€😀x".repeat(32 * 1024);
      const frame = JSON.stringify({
        _tag: "Exit",
        requestId: request.id,
        exit: {
          _tag: "Success",
          value: { version, protocolVersion: PROTOCOL_VERSION, scopes: ["read"] },
        },
      });
      // Like the server: parts only for a client that asked for them. Whole, the frame takes
      // longer to arrive than the ping timeout allows.
      const parts = new URL(socket.url).searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM)
        ? splitSocketFrame(frame)
        : [frame];
      for (const part of parts) {
        yield* TestClock.adjust((new TextEncoder().encode(part).byteLength / 4000) * 1000);
        socket.receive(part);
      }
      yield* Fiber.join(ready);
    }).pipe(Effect.scoped),
  );
});
