// @effect-diagnostics nodeBuiltinImport:off -- a real listener occupies the port under test.
import * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Net from "./Net.ts";

// Containers can allow binding addresses they do not have (ip_nonlocal_bind), so the probe
// below only means something where a plain bind fails too.
const canBindRaw = (host: string) =>
  Effect.callback<boolean>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", () => resume(Effect.succeed(false)));
    server.listen(0, host, () => server.close(() => resume(Effect.succeed(true))));
  });

const listenOn = (host: string) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const server = NodeNet.createServer();
      server.listen(0, host, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );

const portOf = (server: NodeNet.Server) => {
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
};

it.layer(Net.layer)("NetService", (it) => {
  it.effect("reports a port as taken while a listener holds it and free once it closes", () =>
    Effect.gen(function* () {
      const net = yield* Net.NetService;
      const port = yield* Effect.scoped(
        Effect.gen(function* () {
          const port = portOf(yield* listenOn("127.0.0.1"));
          assert.isFalse(yield* net.canListenOnHost(port, "127.0.0.1"));
          assert.isFalse(yield* net.probeListenOnHost(port, "127.0.0.1"));
          return port;
        }),
      );
      assert.isTrue(yield* net.canListenOnHost(port, "127.0.0.1"));
    }),
  );

  it.effect("fails a probe on an address this machine does not have", () =>
    Effect.gen(function* () {
      const net = yield* Net.NetService;
      const port = yield* net.reserveLoopbackPort();
      // TEST-NET-1 (RFC 5737) is never assigned to a local interface.
      if (yield* canBindRaw("192.0.2.123")) return;
      const error = yield* Effect.flip(net.probeListenOnHost(port, "192.0.2.123"));
      assert.deepStrictEqual(
        [error._tag, error.host, error.code],
        ["NetListenError", "192.0.2.123", "EADDRNOTAVAIL"],
      );
      assert.isFalse(yield* net.canListenOnHost(port, "192.0.2.123"));
    }),
  );

  it.effect("reserves a port that is free again once it returns", () =>
    Effect.gen(function* () {
      const net = yield* Net.NetService;
      const port = yield* net.reserveLoopbackPort();
      assert.isAbove(port, 0);
      assert.isTrue(yield* net.canListenOnHost(port, "127.0.0.1"));
    }),
  );
});
