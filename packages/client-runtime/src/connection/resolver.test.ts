import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PROTOCOL_VERSION } from "@toolspell/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as Redacted from "effect/Redacted";

import { BearerCredential, CookieCredential } from "../authorization/credential.ts";
import { PrimaryConnectionTarget } from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const target = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-test"),
  label: "Test server",
  httpBaseUrl: "http://toolspell.test:3883/",
  wsBaseUrl: "ws://toolspell.test:3883/",
  credential: new CookieCredential(),
});

/** Answers each request by its path, as a server would, and records what the client asked. */
type Route = Response | ((request: { readonly headers: Headers }) => Response);

const fakeServer = (routes: Record<string, Route>) => {
  const requests: Array<string> = [];
  const layer = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        requests.push(`${request.method} ${url.pathname}`);
        const route = routes[url.pathname] ?? new Response(null, { status: 404 });
        const response =
          typeof route === "function"
            ? route({ headers: new Headers(request.headers as Record<string, string>) })
            : route;
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  return { layer, requests };
};

const prepare = (
  routes: Record<string, Route>,
  credential: PrimaryConnectionTarget["credential"] = target.credential,
) => {
  const server = fakeServer({
    [DESCRIPTOR]: () =>
      Response.json({ environmentId: "environment-test", serverVersion: "1.2.3" }),
    ...routes,
  });
  return Effect.gen(function* () {
    const resolver = Context.get(
      yield* Layer.build(ConnectionResolver.layer.pipe(Layer.provide(server.layer))),
      ConnectionResolver.ConnectionResolver,
    );
    return yield* resolver.prepare({
      target: new PrimaryConnectionTarget({ ...target, credential }),
    });
  }).pipe(
    Effect.scoped,
    Effect.result,
    Effect.map((result) => ({ result, requests: server.requests })),
  );
};

const DESCRIPTOR = "/.well-known/toolspell/environment";

const health = (protocolVersion: number) =>
  Response.json({ ok: true, version: "1.2.3", protocolVersion });

describe("access check before the socket", () => {
  it.effect("prepares a socket with the protocol version for a paired client", () =>
    Effect.gen(function* () {
      const { result, requests } = yield* prepare({
        "/health": health(PROTOCOL_VERSION),
        "/api/auth/session": Response.json({ authenticated: true, scopes: ["read", "operate"] }),
      });
      assert.deepStrictEqual(requests, [
        "GET /.well-known/toolspell/environment",
        "GET /health",
        "GET /api/auth/session",
      ]);
      assert.isTrue(result._tag === "Success");
      if (result._tag !== "Success") return;
      assert.deepStrictEqual(result.success.scopes, ["read", "operate"]);
      assert.isTrue(result.success.pairable);
      assert.strictEqual(result.success.serverVersion, "1.2.3");
      assert.strictEqual(
        result.success.socketUrl,
        `ws://toolspell.test:3883/ws?protocol=${PROTOCOL_VERSION}&frameParts=1`,
      );
    }),
  );

  it.effect.each([
    {
      name: "no session",
      protocolVersion: PROTOCOL_VERSION,
      health: 200,
      error: "ConnectionUnpairedError",
      requests: ["GET /.well-known/toolspell/environment", "GET /health", "GET /api/auth/session"],
    },
    {
      name: "a server on a newer protocol",
      protocolVersion: PROTOCOL_VERSION + 1,
      health: 200,
      error: "ConnectionIncompatibleError",
      requests: ["GET /.well-known/toolspell/environment", "GET /health"],
    },
    // Protocol 2 lacked the environment id on `server.getInfo`: never half-connected. Pinned, so
    // reverting the bump cannot make this test another one.
    {
      name: "a server on protocol 2",
      protocolVersion: 2,
      health: 200,
      error: "ConnectionIncompatibleError",
      requests: ["GET /.well-known/toolspell/environment", "GET /health"],
    },
    {
      name: "a server that does not answer its health check",
      protocolVersion: PROTOCOL_VERSION,
      health: 503,
      error: "ConnectionTransientError",
      requests: ["GET /.well-known/toolspell/environment", "GET /health"],
    },
    {
      name: "another environment at the same address",
      environmentId: "environment-other",
      protocolVersion: PROTOCOL_VERSION,
      health: 200,
      error: "ConnectionEnvironmentChangedError",
      requests: ["GET /.well-known/toolspell/environment"],
    },
  ] as const)("refuses $name with $error", (row) =>
    Effect.gen(function* () {
      const { result, requests } = yield* prepare({
        [DESCRIPTOR]: Response.json({
          environmentId: "environmentId" in row ? row.environmentId : "environment-test",
          serverVersion: "1.2.3",
        }),
        "/health":
          row.health === 200 ? health(row.protocolVersion) : new Response(null, { status: 503 }),
        "/api/auth/session": Response.json({ authenticated: false, scopes: [] }),
      });
      assert.strictEqual(result._tag === "Failure" && result.failure._tag, row.error);
      assert.deepStrictEqual(requests, [...row.requests]);
    }),
  );

  const DESKTOP_AUTH = {
    policy: "desktop-managed-local",
    bootstrapMethods: ["desktop-bootstrap"],
    sessionMethods: ["bearer-access-token"],
  };

  it.effect("tells a browser when the server takes no pairing links", () =>
    Effect.gen(function* () {
      const { result } = yield* prepare({
        "/health": health(PROTOCOL_VERSION),
        "/api/auth/session": Response.json({
          authenticated: false,
          scopes: [],
          auth: DESKTOP_AUTH,
        }),
      });
      assert.isTrue(result._tag === "Failure" && result.failure._tag === "ConnectionUnpairedError");
      if (result._tag !== "Failure" || result.failure._tag !== "ConnectionUnpairedError") return;
      assert.isFalse(result.failure.pairable);
    }),
  );

  it.effect("tells a paired client when the server takes no pairing links", () =>
    Effect.gen(function* () {
      const { result } = yield* prepare({
        "/health": health(PROTOCOL_VERSION),
        "/api/auth/session": Response.json({
          authenticated: true,
          scopes: ["read", "operate", "admin"],
          auth: DESKTOP_AUTH,
        }),
      });
      assert.isTrue(result._tag === "Success" && !result.success.pairable);
    }),
  );

  it.effect("asks a bearer client's provider again once instead of showing pairing", () =>
    Effect.gen(function* () {
      const renewed: Array<string> = [];
      const sent: Array<string | null> = [];
      const credential = new BearerCredential({
        provider: {
          current: Effect.succeed(Redacted.make("revoked")),
          renew: (refused) =>
            Effect.sync(() => {
              renewed.push(Redacted.value(refused));
              return Redacted.make("also-revoked");
            }),
        },
      });
      const { result, requests } = yield* prepare(
        {
          "/health": health(PROTOCOL_VERSION),
          "/api/auth/session": (request) => {
            sent.push(request.headers.get("authorization"));
            return Response.json({ authenticated: false, scopes: [] });
          },
        },
        credential,
      );
      assert.isTrue(
        result._tag === "Failure" &&
          result.failure._tag === "ConnectionTransientError" &&
          result.failure.reason === "unauthorized",
      );
      // Each check names its token, and the renewal the one the server refused.
      assert.deepStrictEqual(sent, ["Bearer revoked", "Bearer also-revoked"]);
      assert.deepStrictEqual(renewed, ["revoked"]);
      assert.deepStrictEqual(requests, [
        "GET /.well-known/toolspell/environment",
        "GET /health",
        "GET /api/auth/session",
        "GET /api/auth/session",
      ]);
    }),
  );
});
