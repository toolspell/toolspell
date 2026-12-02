import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PROTOCOL_VERSION } from "@toolspell/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { BearerCredential, CookieCredential } from "../authorization/credential.ts";
import { PrimaryConnectionTarget, type PreparedConnection } from "./model.ts";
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

describe("host check", () => {
  const prepared: PreparedConnection = {
    environmentId: target.environmentId,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: "ws://toolspell.test:3883/ws",
    scopes: ["read"],
    pairable: false,
    serverVersion: "1.2.3",
    target: new PrimaryConnectionTarget({
      ...target,
      credential: new BearerCredential({
        provider: {
          current: Effect.succeed(Redacted.make("secret")),
          renew: () => Effect.succeed(Redacted.make("secret")),
        },
      }),
    }),
  };

  /** Runs one host check over fetch, as a browser would, and records what fetch was given. */
  const checkHost = (respond: (signal: AbortSignal) => Promise<Response>) => {
    const sent: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      sent.push({ url: new Request(input).url, init });
      return respond(init?.signal ?? new AbortController().signal);
    };
    const http = FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return Effect.gen(function* () {
      const resolver = Context.get(
        yield* Layer.build(ConnectionResolver.layer.pipe(Layer.provide(http))),
        ConnectionResolver.ConnectionResolver,
      );
      return yield* Effect.forkScoped(resolver.checkHost(prepared));
    }).pipe(Effect.map((fiber) => ({ fiber, sent })));
  };

  const descriptor = (environmentId: string) => () =>
    Promise.resolve(Response.json({ environmentId, serverVersion: "1.2.3" }));

  it.effect.each([
    { name: "the same environment", respond: descriptor("environment-test"), check: "answered" },
    { name: "another environment", respond: descriptor("environment-other"), check: "silent" },
    {
      name: "a failed request",
      respond: () => Promise.reject(new TypeError("Failed to fetch")),
      check: "silent",
    },
    {
      name: "an error status",
      respond: () => Promise.resolve(new Response(null, { status: 503 })),
      check: "silent",
    },
  ] as const)("calls $name $check", (row) =>
    Effect.gen(function* () {
      const { fiber, sent } = yield* checkHost(row.respond);
      assert.strictEqual(yield* Fiber.join(fiber), row.check);
      assert.strictEqual(sent.length, 1);
      const [request] = sent;
      assert.strictEqual(request?.url, `http://toolspell.test:3883${DESCRIPTOR}`);
      // A cached answer would speak for a host that is gone; the public descriptor needs no token.
      assert.strictEqual(request?.init?.cache, "no-store");
      assert.isNull(new Headers(request?.init?.headers).get("authorization"));
    }).pipe(Effect.scoped),
  );

  it.effect("calls a host silent that does not answer within 2.5 seconds", () =>
    Effect.gen(function* () {
      let aborted = false;
      const { fiber } = yield* checkHost(
        (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            });
          }),
      );
      yield* TestClock.adjust(2499);
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* Fiber.join(fiber), "silent");
      assert.isTrue(aborted);
    }).pipe(Effect.scoped),
  );
});

describe("descriptor hand-off from a host check", () => {
  const HEALTH = "/health";
  const SESSION = "/api/auth/session";
  const TICKET = "/api/auth/websocket-ticket/rpc";
  const bearer = new BearerCredential({
    provider: {
      current: Effect.succeed(Redacted.make("secret")),
      renew: () => Effect.succeed(Redacted.make("secret")),
    },
  });

  it.effect.each([
    { name: "reuses it once over HTTPS", url: "https://toolspell.example.com/", reused: true },
    // A cookie client must see a swapped environment's descriptor, or it reads the refused cookie
    // as unpaired.
    {
      name: "reads again for a cookie client",
      url: "https://toolspell.example.com/",
      cookie: true,
    },
    // After a network change, a plain-http address can belong to another machine.
    { name: "reads again over plain http on loopback", url: "http://127.0.0.1:3883/" },
    { name: "reads again over plain http on the LAN", url: "http://192.168.1.20:3883/" },
    {
      name: "reuses it up to five seconds old",
      url: "https://toolspell.example.com/",
      after: 5000,
      reused: true,
    },
    { name: "reads again once it is older", url: "https://toolspell.example.com/", after: 5001 },
    // A host back on the right environment a moment later is not blocked.
    {
      name: "reads again after another environment answered",
      url: "https://toolspell.example.com/",
      checks: ["environment-other"],
    },
    {
      name: "reads again after a later check failed",
      url: "https://toolspell.example.com/",
      checks: ["environment-test", 503],
    },
  ] as const)("$name", (row) =>
    Effect.gen(function* () {
      const checks = "checks" in row ? row.checks : (["environment-test"] as const);
      const answers: Array<string | number> = [...checks];
      const server = fakeServer({
        [DESCRIPTOR]: () => {
          const answer = answers.shift() ?? "environment-test";
          return typeof answer === "number"
            ? new Response(null, { status: answer })
            : Response.json({ environmentId: answer, serverVersion: "1.2.3" });
        },
        [HEALTH]: () => health(PROTOCOL_VERSION),
        [SESSION]: () => Response.json({ authenticated: true, scopes: ["read"] }),
        [TICKET]: () => Response.json({ ticket: "ticket", expiresAt: 0 }),
      });
      const resolver = Context.get(
        yield* Layer.build(ConnectionResolver.layer.pipe(Layer.provide(server.layer))),
        ConnectionResolver.ConnectionResolver,
      );
      const at = new PrimaryConnectionTarget({
        ...target,
        httpBaseUrl: row.url,
        credential: "cookie" in row ? new CookieCredential() : bearer,
      });
      const prepared: PreparedConnection = {
        environmentId: at.environmentId,
        httpBaseUrl: row.url,
        socketUrl: "wss://toolspell.test/ws",
        scopes: ["read"],
        pairable: true,
        serverVersion: "1.2.3",
        target: at,
      };
      for (const _ of checks) yield* resolver.checkHost(prepared);
      server.requests.length = 0;

      if ("after" in row) yield* TestClock.adjust(row.after);
      for (const _ of [1, 2]) yield* resolver.prepare({ target: at });
      // A cookie client needs no socket ticket.
      const connect = "cookie" in row ? [] : [`POST ${TICKET}`];
      const fetchedAgain = [`GET ${DESCRIPTOR}`, `GET ${HEALTH}`, `GET ${SESSION}`, ...connect];
      const reused = [`GET ${HEALTH}`, `GET ${SESSION}`, ...connect];
      assert.deepStrictEqual(server.requests, [
        ...("reused" in row ? reused : fetchedAgain),
        ...fetchedAgain,
      ]);
    }).pipe(Effect.scoped),
  );
});
