// Adapted from T3 Code (MIT): apps/server/src/httpResponseErrorGuard.test.ts.
// @effect-diagnostics nodeBuiltinImport:off - exercises the raw Node server on a real socket.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, describe, it } from "@effect/vitest";
import type { DatabaseMigrationProgress } from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import {
  createGuardedServer,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";

interface Answer {
  readonly status: number | undefined;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

const UPGRADE_HEADERS = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  "sec-websocket-version": "13",
};

const request = (port: number, path: string, headers: NodeHttp.OutgoingHttpHeaders = {}) =>
  new Promise<Answer>((resolve, reject) => {
    const outgoing = NodeHttp.get(
      { host: "127.0.0.1", port, path, agent: false, headers },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode, headers: response.headers, body }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode, headers: response.headers, body: "" });
    });
  });

const listen = (server: NodeHttp.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port)),
  );

const close = (server: NodeHttp.Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

describe("guarded HTTP server", () => {
  it("survives a failed response and keeps serving", async () => {
    const errors: Array<unknown> = [];
    const failed = Promise.withResolvers<void>();
    const server = createGuardedServer((error) => {
      errors.push(error);
      failed.resolve();
    });
    server.on("request", (incoming, response) => {
      response.end("ok");
      // Unguarded, the write's `error` event is uncaught and ends the process.
      if (incoming.url === "/late") response.write("too late");
    });
    const port = await listen(server);
    try {
      assert.strictEqual((await request(port, "/late")).status, 200);
      await failed.promise;
      assert.strictEqual(
        (errors[0] as NodeJS.ErrnoException | undefined)?.code,
        "ERR_STREAM_WRITE_AFTER_END",
      );
      assert.strictEqual((await request(port, "/")).status, 200);
    } finally {
      await close(server);
    }
  });
});

describe("keepIdleConnections", () => {
  it("keeps idle connections past Node's 5 s, and ends one that finishes after close", async () => {
    const server = keepIdleConnections(NodeHttp.createServer());
    assert.strictEqual(server.keepAliveTimeout, HTTP_KEEP_ALIVE_TIMEOUT_MS);
    const body = "x".repeat(1_000_000);
    const closed = Promise.withResolvers<void>();
    server.on("request", (_incoming, response) => {
      // The server shuts down while this request is in flight.
      server.close(() => closed.resolve());
      response.end(body);
    });
    const port = await listen(server);
    const agent = new NodeHttp.Agent({ keepAlive: true });
    try {
      const received = await new Promise<number>((resolve, reject) => {
        NodeHttp.get({ host: "127.0.0.1", port, agent }, (response) => {
          let bytes = 0;
          response.on("data", (chunk: Buffer) => (bytes += chunk.length));
          response.on("end", () => resolve(bytes));
        }).on("error", reject);
      });
      assert.strictEqual(received, body.length);
      // Left alone, the kept-alive connection would hold the server open for the keep-alive time.
      await closed.promise;
    } finally {
      agent.destroy();
    }
  });
});

describe("rejectRequestsUntilServing", () => {
  it("answers requests and upgrades with a retry until a handler takes over", async () => {
    let migration: DatabaseMigrationProgress | null = null;
    const server = rejectRequestsUntilServing(createGuardedServer(), () => migration);
    const port = await listen(server);
    try {
      const early = await request(port, "/");
      assert.strictEqual(early.status, 503);
      assert.strictEqual(early.headers["retry-after"], "1");
      assert.deepStrictEqual(JSON.parse(early.body), { status: "starting", migration: null });
      const page = await request(port, "/", { accept: "text/html" });
      assert.include(page.body, "Starting Toolspell");
      assert.strictEqual(page.headers["cache-control"], "no-store");
      migration = { current: 2, total: 3 };
      assert.deepStrictEqual(JSON.parse((await request(port, "/")).body), {
        status: "starting",
        migration,
      });
      const migrating = await request(port, "/", { accept: "text/html" });
      assert.include(migrating.body, "Upgrading database (2 of 3)");
      const earlyUpgrade = await request(port, "/ws", UPGRADE_HEADERS);
      assert.strictEqual(earlyUpgrade.status, 503);

      server.on("request", (_incoming, response) => response.writeHead(204).end());
      assert.strictEqual((await request(port, "/")).status, 204);
      // Upgrades are handed off on their own.
      assert.strictEqual((await request(port, "/ws", UPGRADE_HEADERS)).status, 503);
      server.on("upgrade", (_incoming, socket) => {
        socket.end(
          "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        );
      });
      assert.strictEqual((await request(port, "/ws", UPGRADE_HEADERS)).status, 101);
    } finally {
      await close(server);
    }
  });

  it.effect("answers early on Effect's server, which adds its own listener before listening", () =>
    Effect.gen(function* () {
      const server = yield* NodeHttpServer.make(
        () => rejectRequestsUntilServing(keepIdleConnections(createGuardedServer())),
        { host: "127.0.0.1", port: 0 },
      );
      const port = (server.address as { readonly port: number }).port;
      const early = yield* Effect.promise(() => request(port, "/"));
      assert.strictEqual(early.status, 503);
      assert.strictEqual(early.headers["retry-after"], "1");
      yield* server.serve(Effect.succeed(HttpServerResponse.empty({ status: 204 })));
      assert.strictEqual((yield* Effect.promise(() => request(port, "/"))).status, 204);
    }).pipe(Effect.scoped),
  );
});
