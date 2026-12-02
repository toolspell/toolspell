// @effect-diagnostics nodeBuiltinImport:off - the static routes serve a client directory on disk.
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ALL_AUTH_SCOPES,
  AUTH_SESSION_PATH,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  CLIENT_TRACES_PATH,
  CommandId,
  EnvironmentDescriptor,
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  STANDARD_AUTH_SCOPES,
  ToolspellRpcs,
  WS_PATH,
  WS_TICKET_QUERY_PARAM,
  WorkspaceId,
  type AuthAccessTokenResult,
  type AuthScope,
  type AuthSessionId,
} from "@toolspell/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import type { ClientSpanRecord } from "@toolspell/shared/observability";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@toolspell/shared/socketFrameParts";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerConfig from "./config.ts";
import { Orchestrator } from "./core/Orchestrator.ts";
import { CLIENT_TRACES_MAX_BYTES, MAX_REQUEST_BYTES, routes, staticRoutes } from "./http.ts";
import * as ClientTraces from "./observability/ClientTraces.ts";
import * as FakeRunner from "./runners/FakeRunner.ts";
import { layerHttpServer, layerServing } from "./server.ts";
import { layerServicesTest } from "./testkit.ts";
import { KEEPALIVE_INTERVAL } from "./ws.ts";

// Literal, so a test fails when a path browsers already call moves.
const PAIR_PATH = "/api/auth/pair";

describe("static client routes", () => {
  it("send a security policy with pages, and cache only hashed assets", async () => {
    // CRLF, as a Windows checkout has it; the browser hashes the script with LF.
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-client-"));
    NodeFS.writeFileSync(
      NodePath.join(root, "index.html"),
      '<!doctype html><script>\r\n  boot();\r\n</script><script type="module" src="/a.js"></script>',
    );
    NodeFS.writeFileSync(NodePath.join(root, "favicon.svg"), "<svg/>");
    NodeFS.mkdirSync(NodePath.join(root, "assets"));
    NodeFS.writeFileSync(NodePath.join(root, "assets", "index-Bx3_k9-Q.js"), "export {};");
    const { handler, dispose } = HttpRouter.toWebHandler(
      staticRoutes.pipe(
        Layer.provide(ServerConfig.layerTest({ staticDir: Option.some(root) })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeHttpPlatform.layer)),
      ),
      { disableLogger: true },
    );
    try {
      const get = async (path: string) => {
        const response = await handler(
          new Request(`http://localhost${path}`, { headers: { accept: "text/html" } }),
        );
        assert.strictEqual(response.status, 200, path);
        return response.headers;
      };
      // The SPA fallback serves index.html for client routes, which needs the policy as much.
      for (const path of ["/", "/workspaces/abc"]) {
        const headers = await get(path);
        assert.include(
          headers.get("content-security-policy"),
          "script-src 'self' 'sha256-HWJmK22GE8bxWlhwDDLrv+tra1MCoS4w8uHujufVXjs=';",
          path,
        );
        assert.include(headers.get("content-security-policy"), "frame-ancestors 'none'", path);
        // Revalidated every time, so an update's new bundle names reach the client at once.
        assert.strictEqual(headers.get("cache-control"), "no-cache", path);
        assert.isNull(headers.get("etag"), path);
      }
      const asset = await get("/assets/index-Bx3_k9-Q.js");
      assert.isNull(asset.get("content-security-policy"));
      assert.strictEqual(asset.get("cache-control"), "public, max-age=31536000, immutable");
      assert.strictEqual((await get("/favicon.svg")).get("cache-control"), "no-cache");
    } finally {
      await dispose();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A request body that counts the bytes the server pulled from it. */
const countedBody = (bytes: number) => {
  const chunk = new Uint8Array(16 * 1024).fill(0x20);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (sent >= bytes) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    },
    // Nothing is read ahead, so `pulled` counts only what the server asked for.
    { highWaterMark: 0 },
  );
  return { body, pulled: () => sent };
};

describe("request bodies", () => {
  it.each([
    // Refused on the header alone.
    { name: "a declared length over the cap", declared: true, maxPulled: 0 },
    // Read up to the 64 KiB cap plus the chunk that crossed it.
    { name: "a chunked body over the cap", declared: false, maxPulled: 80 * 1024 },
  ])("$name gets 413 before the body is buffered", async ({ declared, maxPulled }) => {
    const { handler, dispose } = HttpRouter.toWebHandler(
      routes.pipe(
        Layer.provideMerge(layerServicesTest(FakeRunner.layer())),
        Layer.provide(NodeHttpServer.layerHttpServices),
      ),
      { disableLogger: true },
    );
    const pair = (init: RequestInit) =>
      handler(new Request(`http://localhost${PAIR_PATH}`, { method: "POST", ...init }));
    try {
      const length = 1024 * 1024;
      const { body, pulled } = countedBody(length);
      const response = await pair({
        headers: declared ? { "content-length": String(length) } : {},
        body,
        duplex: "half",
      });
      assert.strictEqual(response.status, 413);
      assert.isAtMost(pulled(), maxPulled);
      // A small body still reaches the route, which rejects the unknown token.
      const small = await pair({
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "unknown" }),
      });
      assert.strictEqual(small.status, 401);
      // Clients show this message on the pairing screen.
      assert.deepInclude(await small.json(), {
        message: "This pairing link is invalid, expired or already used.",
      });
    } finally {
      await dispose();
    }
  });
});

const decodeDescriptor = Schema.decodeUnknownSync(EnvironmentDescriptor);

describe("environment metadata", () => {
  it("answers without a session, and a home keeps its environment id across restarts", async () => {
    const homes = [0, 1].map(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-environment-")),
    );
    const start = async (homeDir: string) => {
      const stateDir = NodePath.join(homeDir, "userdata");
      const { handler, dispose } = HttpRouter.toWebHandler(
        routes.pipe(
          Layer.provideMerge(
            layerServicesTest(FakeRunner.layer(), {
              homeDir,
              stateDir,
              databasePath: NodePath.join(stateDir, "state.sqlite"),
            }),
          ),
          Layer.provide(NodeHttpServer.layerHttpServices),
        ),
        { disableLogger: true },
      );
      try {
        const health = await handler(new Request("http://localhost/health"));
        assert.deepStrictEqual(await health.json(), {
          ok: true,
          version: "0.0.0-test",
          protocolVersion: PROTOCOL_VERSION,
        });
        const response = await handler(
          new Request("http://localhost/.well-known/toolspell/environment"),
        );
        assert.strictEqual(response.status, 200);
        return decodeDescriptor(await response.json());
      } finally {
        await dispose();
      }
    };
    try {
      const first = await start(homes[0]!);
      const restarted = await start(homes[0]!);
      const otherHome = await start(homes[1]!);
      assert.strictEqual(first.serverVersion, "0.0.0-test");
      // Clients choose between pairing and the desktop bootstrap before they hold a session.
      assert.deepStrictEqual(first.auth, {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie", "bearer-access-token"],
      });
      assert.strictEqual(restarted.environmentId, first.environmentId);
      assert.notStrictEqual(otherHome.environmentId, first.environmentId);
    } finally {
      for (const home of homes) NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});

// A real loopback server with the production wiring: routes, socket route, and limits.
const loopbackWith = (config: Partial<ServerConfig.ServerConfigShape> = {}) =>
  Layer.mergeAll(layerHttpServer, FetchHttpClient.layer).pipe(
    Layer.provideMerge(layerServicesTest(FakeRunner.layer(), config)),
  );
const layerLoopback = loopbackWith();

const TOKEN_PATH = "/oauth/token";
const TICKET_PATH = "/api/auth/websocket-ticket";

const createGrant = (scopes: ReadonlyArray<AuthScope>) =>
  Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
    auth.createPairingGrant({ scopes, subject: EnvironmentAuth.AUTH_SUBJECTS.pairingLink }),
  );

/** A paired session, as the cookie header a browser would send for it. */
const pairSession = (scopes: ReadonlyArray<AuthScope>) =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const config = yield* ServerConfig.ServerConfig;
    const paired = yield* auth.pair((yield* createGrant(scopes)).token, "test", undefined);
    return {
      id: paired.session.id,
      expiresAt: paired.session.expiresAt,
      cookie: `${config.sessionCookieName}=${Redacted.value(paired.token)}`,
    };
  });

/** A session the client holds itself, as the authorization header it sends. */
const bearerSession = (scopes: ReadonlyArray<AuthScope>, ttl?: Duration.Duration) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const { session, token } = yield* sessions.issue({
      subject: EnvironmentAuth.AUTH_SUBJECTS.pairingLink,
      method: "bearer-access-token",
      scopes,
      label: "test",
      ...(ttl === undefined ? {} : { ttl }),
    });
    return {
      id: session.id,
      expiresAt: session.expiresAt,
      authorization: `Bearer ${Redacted.value(token)}`,
    };
  });

const serverOrigin = HttpServer.addressFormattedWith(Effect.succeed);

const send = (method: "GET" | "POST" | "OPTIONS", path: string, headers: Record<string, string>) =>
  Effect.flatMap(serverOrigin, (origin) =>
    HttpClientRequest.make(method)(`${origin}${path}`).pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClient.execute,
    ),
  );

/** Trades a bootstrap credential at the token route, as a bearer client does. */
const exchangeToken = (
  subjectToken: string,
  options: { readonly headers?: Record<string, string>; readonly scope?: string } = {},
) =>
  Effect.flatMap(serverOrigin, (origin) =>
    HttpClientRequest.post(`${origin}${TOKEN_PATH}`).pipe(
      HttpClientRequest.setHeaders(options.headers ?? {}),
      HttpClientRequest.bodyUrlParams({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: subjectToken,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        ...(options.scope === undefined ? {} : { scope: options.scope }),
      }),
      HttpClient.execute,
    ),
  );

/** A ticket from the ticket route, for the session these headers carry. */
const mintTicket = (headers: Record<string, string>) =>
  Effect.gen(function* () {
    const response = yield* send("POST", `${TICKET_PATH}/rpc`, headers);
    assert.strictEqual(response.status, 200);
    const { ticket } = (yield* response.json) as { readonly ticket: unknown };
    assert.isString(ticket);
    assert.isNotEmpty(ticket);
    return ticket as string;
  });

const ticketFor = (id: AuthSessionId) =>
  Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
    auth.issueWebSocketTicket({ id }, "rpc"),
  ).pipe(Effect.map(({ ticket }) => Redacted.value(ticket)));

const socketQuery = (ticket?: string) =>
  `${PROTOCOL_QUERY_PARAM}=${PROTOCOL_VERSION}${
    ticket === undefined ? "" : `&${WS_TICKET_QUERY_PARAM}=${encodeURIComponent(ticket)}`
  }`;

/** The status line of a WebSocket upgrade attempt: 101 when the server accepts it. */
const upgradeStatus = (origin: string, query: string, headers: Record<string, string>) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const request = NodeHttp.request(`${origin}${WS_PATH}?${query}`, {
          headers: {
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            ...headers,
          },
        });
        request.once("response", (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        request.once("upgrade", (response, socket) => {
          socket.destroy();
          resolve(response.statusCode ?? 0);
        });
        request.once("error", reject);
        request.end();
      }),
  );

// Node's WebSocket takes handshake headers, such as the session cookie; a browser sets them itself.
const layerNodeWebSocket = Layer.succeed(Socket.WebSocketConstructor)(
  (url, options) =>
    new globalThis.WebSocket(url, options as ConstructorParameters<typeof WebSocket>[1]),
);

/** How a client presents its session at the upgrade: handshake headers, or a ticket. */
interface SocketCredential {
  readonly headers?: Record<string, string>;
  readonly ticket?: string;
}

const socketUrl = (origin: string, credential: SocketCredential) =>
  `${origin.replace(/^http/, "ws")}${WS_PATH}?${socketQuery(credential.ticket)}`;

const openSocket = Effect.fn("test.openSocket")(function* (
  credential: SocketCredential,
  query = "",
) {
  const origin = yield* serverOrigin;
  const socket = new globalThis.WebSocket(`${socketUrl(origin, credential)}${query}`, {
    headers: credential.headers ?? {},
  });
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<CloseEvent>();
  socket.addEventListener("open", () => opened.resolve());
  socket.addEventListener("close", closed.resolve);
  yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
  yield* Effect.promise(() => opened.promise);
  return { socket, closed: Effect.promise(() => closed.promise) };
});

const rpcClient = Effect.fn("test.rpcClient")(function* (credential: SocketCredential) {
  const origin = yield* serverOrigin;
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide([
      Socket.layerWebSocket(socketUrl(origin, credential), {
        headers: credential.headers ?? {},
      }).pipe(Layer.provide(layerNodeWebSocket)),
      RpcSerialization.layerJson,
    ]),
  );
  // Built in the test's scope, so the socket outlives this helper.
  const context = yield* Layer.build(protocol);
  return yield* RpcClient.make(ToolspellRpcs, { flatten: true }).pipe(Effect.provide(context));
});

describe("transport guards", () => {
  it.layer(layerLoopback, { excludeTestServices: true })((it) => {
    it.effect.each([
      { name: "an up-to-date, paired, same-origin client", origin: "self", status: 101 },
      { name: "a client that sends no origin, such as a CLI", status: 101 },
      { name: "the desktop app's window", origin: "toolspell://app", status: 101 },
      { name: "no protocol version", query: "", status: 426 },
      {
        name: "a newer protocol version",
        query: `${PROTOCOL_QUERY_PARAM}=${PROTOCOL_VERSION + 1}`,
        status: 426,
      },
      {
        // Pinned: protocol 2 lacked the environment id, and reverting the bump must fail this.
        name: "protocol version 2",
        query: `${PROTOCOL_QUERY_PARAM}=2`,
        status: 426,
      },
      { name: "a foreign origin", origin: "http://evil.test", status: 403 },
      { name: "no session cookie", credential: "none", status: 401 },
      { name: "an unknown session cookie", credential: "forged-cookie", status: 401 },
      { name: "a bearer token, as the CLI sends it", credential: "bearer", status: 101 },
      // A ticket is no ambient credential: the client that minted it may use it from anywhere.
      {
        name: "a ticket, from another origin",
        credential: "ticket",
        origin: "http://evil.test",
        status: 101,
      },
      { name: "a forged ticket", credential: "forged-ticket", status: 401 },
      { name: "a ticket of a revoked session", credential: "revoked-ticket", status: 401 },
    ] as const)("a socket upgrade from $name gets $status", (row) =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* pairSession(STANDARD_AUTH_SCOPES);
        const bearer = yield* bearerSession(STANDARD_AUTH_SCOPES);
        const credential = "credential" in row ? row.credential : "cookie";
        const headers = {
          cookie: { cookie: session.cookie },
          "forged-cookie": { cookie: "toolspell_session_test=forged" },
          bearer: { authorization: bearer.authorization },
        }[credential as string];
        const ticket =
          credential === "ticket"
            ? yield* ticketFor(session.id)
            : credential === "revoked-ticket"
              ? yield* ticketFor(bearer.id).pipe(Effect.tap(() => auth.revokeSession(bearer.id)))
              : credential === "forged-ticket"
                ? "eyJ2IjoxfQ.forged"
                : undefined;
        const origin = yield* serverOrigin;
        const status = yield* upgradeStatus(
          origin,
          "query" in row ? row.query : socketQuery(ticket),
          {
            ...headers,
            ...("origin" in row ? { origin: row.origin === "self" ? origin : row.origin } : {}),
          },
        );
        assert.strictEqual(status, row.status);
      }),
    );

    it.effect("a standard session subscribes, and an admin-only call is denied", () =>
      Effect.gen(function* () {
        const standard = yield* rpcClient({
          headers: { cookie: (yield* pairSession(STANDARD_AUTH_SCOPES)).cookie },
        });
        const first = yield* standard("workspaces.subscribe", {}).pipe(
          Stream.take(1),
          Stream.runCollect,
        );
        assert.strictEqual(first[0]?.type, "snapshot");
        const denied = yield* standard("auth.listSessions", undefined).pipe(Effect.flip);
        assert.deepInclude(denied, { _tag: "AuthorizationError", requiredScope: "admin" });

        // The same call from an admin succeeds, so the denial is the scope and nothing else.
        const admin = yield* rpcClient({
          headers: { cookie: (yield* pairSession(ALL_AUTH_SCOPES)).cookie },
        });
        assert.isAtLeast((yield* admin("auth.listSessions", undefined)).length, 2);
      }).pipe(Effect.scoped),
    );

    it.effect("the socket reports the environment the descriptor does", () =>
      Effect.gen(function* () {
        const descriptor = yield* send("GET", "/.well-known/toolspell/environment", {}).pipe(
          Effect.flatMap((response) => response.json),
        );
        const client = yield* rpcClient({
          headers: { cookie: (yield* pairSession(STANDARD_AUTH_SCOPES)).cookie },
        });
        const info = yield* client("server.getInfo", undefined);
        assert.strictEqual(
          info.environmentId,
          (descriptor as { environmentId: string }).environmentId,
        );
      }).pipe(Effect.scoped),
    );

    it.effect("revoking a session closes its open socket", () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* pairSession(STANDARD_AUTH_SCOPES);
        const { closed } = yield* openSocket({ headers: { cookie: session.cookie } });
        assert.isTrue(yield* auth.revokeSession(session.id));
        yield* closed;
      }).pipe(Effect.scoped),
    );

    it.effect("a ticket opens a socket of its session, which revoking the session closes", () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const bearer = yield* bearerSession(STANDARD_AUTH_SCOPES);
        const headers = { authorization: bearer.authorization };
        // A client mints a fresh ticket for each connection.
        const client = yield* rpcClient({ ticket: yield* mintTicket(headers) });
        assert.deepStrictEqual(
          (yield* client("server.getInfo", undefined)).scopes,
          STANDARD_AUTH_SCOPES,
        );
        const { closed } = yield* openSocket({ ticket: yield* mintTicket(headers) });
        assert.isTrue(yield* auth.revokeSession(bearer.id));
        yield* closed;
      }).pipe(Effect.scoped),
    );

    it.effect("a standard session signs itself out, and its socket closes", () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const admin = yield* pairSession(ALL_AUTH_SCOPES);
        const session = yield* pairSession(STANDARD_AUTH_SCOPES);
        const { closed } = yield* openSocket({ headers: { cookie: session.cookie } });
        const standard = yield* rpcClient({ headers: { cookie: session.cookie } });

        const denied = yield* standard("auth.revokeSession", { sessionId: admin.id }).pipe(
          Effect.flip,
        );
        assert.deepInclude(denied, { _tag: "AuthorizationError", requiredScope: "admin" });

        yield* standard("auth.signOut", undefined);
        yield* closed;
        const remaining = (yield* auth.listSessions).map(({ id }) => id);
        assert.include(remaining, admin.id);
        assert.notInclude(remaining, session.id);
      }).pipe(Effect.scoped),
    );

    it.effect("a socket message over the cap closes the socket with 1009", () =>
      Effect.gen(function* () {
        const { socket, closed } = yield* openSocket({
          headers: { cookie: (yield* pairSession(STANDARD_AUTH_SCOPES)).cookie },
        });
        socket.send("x".repeat(MAX_REQUEST_BYTES + 1));
        assert.strictEqual((yield* closed).code, 1009);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      { name: "a cross-origin pair request", origin: "http://evil.test", status: 403 },
      { name: "a pair request from the web origin", origin: "http://localhost:0", status: 200 },
      { name: "a pair request from the desktop app", origin: "toolspell://app", status: 200 },
      { name: "a pair request without an origin", status: 200 },
    ] as const)("$name gets $status", (row) =>
      Effect.gen(function* () {
        const grant = yield* createGrant(STANDARD_AUTH_SCOPES);
        const origin = yield* serverOrigin;
        const response = yield* HttpClientRequest.post(`${origin}${PAIR_PATH}`).pipe(
          HttpClientRequest.setHeaders("origin" in row ? { origin: row.origin } : {}),
          HttpClientRequest.bodyJsonUnsafe({ token: grant.token }),
          HttpClient.execute,
        );
        assert.strictEqual(response.status, row.status);
        const cookie = response.headers["set-cookie"];
        if (row.status === 403) {
          assert.isUndefined(cookie);
        } else {
          // naming-allow: the session token format
          assert.match(cookie ?? "", /^toolspell_session_test=tspell_sess_[\w-]+\.[\w-]+;/);
          assert.match(cookie ?? "", /;\s*HttpOnly/i);
          assert.match(cookie ?? "", /;\s*SameSite=Strict/i);
          assert.match(cookie ?? "", /;\s*Path=\/(;|$)/i);
          assert.strictEqual(response.headers["cache-control"], "no-store");
          // The cookie ends with its session.
          const { expiresAt } = (yield* response.json) as { readonly expiresAt: number };
          const expires = DateTime.toDateUtc(DateTime.makeUnsafe(expiresAt)).toUTCString();
          assert.include(cookie, `Expires=${expires}`);
        }
      }),
    );

    it.effect.each([
      { name: "no credential", credential: "none", method: undefined },
      { name: "an unknown cookie", credential: "forged-cookie", method: undefined },
      { name: "a paired cookie", credential: "cookie", method: "browser-session-cookie" },
      // Cookies span ports: a page on another one must not ride the session.
      {
        name: "a cookie from another localhost port",
        credential: "foreign-cookie",
        method: undefined,
      },
      { name: "a bearer token", credential: "bearer", method: "bearer-access-token" },
      {
        name: "a bearer token from another origin",
        credential: "foreign-bearer",
        method: "bearer-access-token",
      },
      { name: "a revoked bearer token", credential: "revoked-bearer", method: undefined },
      // Until DPoP lands, a proof-bound request never falls back to bearer.
      { name: "DPoP authorization", credential: "dpop", method: undefined },
    ] as const)("the session check with $name answers with $method", (row) =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* pairSession(STANDARD_AUTH_SCOPES);
        const bearer = yield* bearerSession(STANDARD_AUTH_SCOPES);
        if (row.credential === "revoked-bearer") yield* auth.revokeSession(bearer.id);
        const foreign = { origin: "http://localhost:1" };
        const headers = {
          none: {},
          "forged-cookie": { cookie: "toolspell_session_test=forged" },
          cookie: { cookie: session.cookie },
          "foreign-cookie": { cookie: session.cookie, ...foreign },
          bearer: { authorization: bearer.authorization },
          "foreign-bearer": { authorization: bearer.authorization, ...foreign },
          "revoked-bearer": { authorization: bearer.authorization },
          dpop: { authorization: bearer.authorization.replace("Bearer", "DPoP") },
        }[row.credential];
        const response = yield* send("GET", AUTH_SESSION_PATH, headers);
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers["cache-control"], "no-store");
        // Either way it tells the client how this server admits clients.
        const auth_ = {
          policy: "loopback-browser",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie", "bearer-access-token"],
        };
        assert.deepStrictEqual(
          yield* response.json,
          row.method === undefined
            ? { authenticated: false, scopes: [], auth: auth_ }
            : {
                authenticated: true,
                scopes: STANDARD_AUTH_SCOPES,
                auth: auth_,
                sessionMethod: row.method,
                expiresAt:
                  row.method === "browser-session-cookie" ? session.expiresAt : bearer.expiresAt,
              },
        );
      }),
    );

    it.effect.each([
      { name: "a bearer token", credential: "bearer", status: 200 },
      {
        name: "a bearer token, for the RPC socket",
        credential: "bearer",
        use: "/rpc",
        status: 200,
      },
      { name: "a bearer token from another origin", credential: "foreign-bearer", status: 200 },
      { name: "this server's page's cookie", credential: "cookie", status: 200 },
      { name: "a cookie from another localhost port", credential: "foreign-cookie", status: 401 },
      { name: "no credential", credential: "none", status: 401 },
      { name: "a revoked bearer token", credential: "revoked-bearer", status: 401 },
      { name: "a route other than the socket's", credential: "bearer", use: "/media", status: 400 },
    ] as const)("the ticket route with $name answers $status", (row) =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* pairSession(STANDARD_AUTH_SCOPES);
        const bearer = yield* bearerSession(STANDARD_AUTH_SCOPES);
        if (row.credential === "revoked-bearer") yield* auth.revokeSession(bearer.id);
        const origin = yield* serverOrigin;
        const headers = {
          none: {},
          cookie: { cookie: session.cookie, origin },
          "foreign-cookie": { cookie: session.cookie, origin: "http://localhost:1" },
          bearer: { authorization: bearer.authorization },
          "foreign-bearer": { authorization: bearer.authorization, origin: "https://remote.test" },
          "revoked-bearer": { authorization: bearer.authorization },
        }[row.credential];
        const response = yield* send(
          "POST",
          `${TICKET_PATH}${"use" in row ? row.use : ""}`,
          headers,
        );
        assert.strictEqual(response.status, row.status);
        if (row.status !== 200) return;
        assert.strictEqual(response.headers["cache-control"], "no-store");
        const { ticket } = (yield* response.json) as { readonly ticket: string };
        // Every ticket names its route, the bare route's included.
        const [payload = ""] = ticket.split(".");
        assert.deepInclude(JSON.parse(Result.getOrThrow(Base64Url.decodeString(payload))), {
          kind: "websocket",
          aud: "rpc",
        });
        assert.strictEqual(yield* upgradeStatus(origin, socketQuery(ticket), {}), 101);
        assert.strictEqual(yield* upgradeStatus(origin, socketQuery(ticket), {}), 401);
      }),
    );

    it.effect("the token route trades a pairing link for a bearer token, never a cookie", () =>
      Effect.gen(function* () {
        const grant = yield* createGrant(STANDARD_AUTH_SCOPES);
        // A remote environment's client calls it from an origin of its own.
        const response = yield* exchangeToken(grant.token, {
          headers: { origin: "https://remote.test" },
        });
        assert.strictEqual(response.status, 200);
        assert.isUndefined(response.headers["set-cookie"]);
        assert.strictEqual(response.headers["cache-control"], "no-store");
        const result = (yield* response.json) as AuthAccessTokenResult;
        assert.deepInclude(result, { token_type: "Bearer", scope: "read operate" });
        const status = yield* send("GET", AUTH_SESSION_PATH, {
          authorization: `Bearer ${result.access_token}`,
        }).pipe(Effect.flatMap((checked) => checked.json));
        assert.deepInclude(status, { authenticated: true, sessionMethod: "bearer-access-token" });

        const reused = yield* exchangeToken(grant.token);
        assert.strictEqual(reused.status, 401);
        assert.deepInclude(yield* reused.json, {
          message: "This pairing link is invalid, expired or already used.",
        });
        const fresh = yield* createGrant(STANDARD_AUTH_SCOPES);
        const unknownScope = yield* exchangeToken(fresh.token, { scope: "root" });
        assert.strictEqual(unknownScope.status, 400);
        assert.isUndefined(unknownScope.headers["set-cookie"]);
      }),
    );
  });
});

describe("desktop sessions", () => {
  const layerDesktop = loopbackWith({
    mode: "desktop",
    bootstrapToken: Option.some(Redacted.make("launcher-token")),
  });
  it.layer(layerDesktop, { excludeTestServices: true })((it) => {
    it.effect("a new sign-in ends the app's previous one and closes its socket", () =>
      Effect.gen(function* () {
        const signIn = exchangeToken("launcher-token").pipe(
          Effect.flatMap((response) => response.json),
          Effect.map((result) => `Bearer ${(result as AuthAccessTokenResult).access_token}`),
        );
        const first = yield* signIn;
        const { closed } = yield* openSocket({ headers: { authorization: first } });
        const second = yield* signIn;
        yield* closed;
        assert.strictEqual(
          (yield* send("POST", TICKET_PATH, { authorization: first })).status,
          401,
        );
        assert.strictEqual(
          (yield* send("POST", TICKET_PATH, { authorization: second })).status,
          200,
        );
      }).pipe(Effect.scoped),
    );

    it.effect("pairing links are refused: neither created over RPC nor spent at either route", () =>
      Effect.gen(function* () {
        const { authorization } = yield* bearerSession(ALL_AUTH_SCOPES);
        const admin = yield* rpcClient({ headers: { authorization } });
        const refused = yield* Effect.flip(
          admin("auth.createPairingGrant", { scopes: STANDARD_AUTH_SCOPES }),
        );
        assert.strictEqual(refused._tag, "PairingLinksDisabledError");
        // A link left from a run of this home under another policy.
        const grants = yield* PairingGrantStore.PairingGrantStore;
        const { token } = yield* grants.issue({
          method: "one-time-token",
          subject: EnvironmentAuth.AUTH_SUBJECTS.pairingLink,
          scopes: STANDARD_AUTH_SCOPES,
        });
        const origin = yield* serverOrigin;
        const paired = yield* HttpClientRequest.post(`${origin}${PAIR_PATH}`).pipe(
          HttpClientRequest.setHeaders({ origin }),
          HttpClientRequest.bodyJsonUnsafe({ token }),
          HttpClient.execute,
        );
        for (const response of [paired, yield* exchangeToken(token)]) {
          assert.strictEqual(response.status, 403);
          assert.include(
            ((yield* response.json) as { readonly message: string }).message,
            "takes no pairing links",
          );
        }
        // Neither route spent the link.
        assert.deepInclude(yield* grants.consume(token), { scopes: STANDARD_AUTH_SCOPES });
      }).pipe(Effect.scoped),
    );

    it.effect("the app's credential opens no cookie session at the pair route", () =>
      Effect.gen(function* () {
        const origin = yield* serverOrigin;
        const response = yield* HttpClientRequest.post(`${origin}${PAIR_PATH}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ token: "launcher-token" }),
          HttpClient.execute,
        );
        assert.strictEqual(response.status, 401);
        assert.isUndefined(response.headers["set-cookie"]);
      }),
    );
  });
});

const corsOf = (response: { readonly headers: Readonly<Record<string, string | undefined>> }) => ({
  allowOrigin: response.headers["access-control-allow-origin"],
  allowCredentials: response.headers["access-control-allow-credentials"],
  varyOrigin: /(^|,)\s*origin\s*(,|$)/i.test(response.headers.vary ?? ""),
});

const preflight = (origin: string | undefined) =>
  send("OPTIONS", TOKEN_PATH, {
    ...(origin === undefined ? {} : { origin }),
    "access-control-request-method": "POST",
    "access-control-request-headers": "authorization, content-type, dpop",
  });

describe("cross-origin requests", () => {
  // An installed server, or one serving its own client: there is no dev web origin.
  it.layer(layerLoopback, { excludeTestServices: true })((it) => {
    it.effect("any origin reads the API, never with credentials", () =>
      Effect.gen(function* () {
        const response = yield* preflight("https://remote.test");
        assert.strictEqual(response.status, 204);
        assert.deepStrictEqual(corsOf(response), {
          allowOrigin: "*",
          allowCredentials: undefined,
          varyOrigin: false,
        });
        assert.strictEqual(response.headers["access-control-allow-methods"], "GET, POST, OPTIONS");
        assert.sameMembers((response.headers["access-control-allow-headers"] ?? "").split(","), [
          "authorization",
          "b3",
          "traceparent",
          "content-type",
          "dpop",
        ]);
        assert.strictEqual(response.headers["access-control-max-age"], "600");

        // A browser shows a wildcard answer to no credentialed request, and the cookie of a page
        // on another port authenticates nothing anyway.
        const session = yield* pairSession(STANDARD_AUTH_SCOPES);
        const read = yield* send("GET", AUTH_SESSION_PATH, {
          cookie: session.cookie,
          origin: "http://localhost:1",
        });
        assert.deepStrictEqual(corsOf(read), {
          allowOrigin: "*",
          allowCredentials: undefined,
          varyOrigin: false,
        });
        assert.deepInclude(yield* read.json, { authenticated: false });
      }),
    );
  });

  const DEV_WEB_ORIGIN = "http://localhost:5733";
  const layerDev = loopbackWith({
    webOrigin: DEV_WEB_ORIGIN,
    devWebOrigin: Option.some(DEV_WEB_ORIGIN),
    devAllowedOrigins: ["http://studio.test:5733"],
  });
  it.layer(layerDev, { excludeTestServices: true })((it) => {
    it.effect.each([
      { name: "the dev web origin", origin: DEV_WEB_ORIGIN, allowed: DEV_WEB_ORIGIN },
      { name: "the desktop window", origin: "toolspell-dev://app", allowed: "toolspell-dev://app" },
      {
        name: "a configured extra origin",
        origin: "http://studio.test:5733",
        allowed: "http://studio.test:5733",
      },
      // Like an installed server's answer to anyone: readable, never with credentials.
      { name: "another localhost port", origin: "http://localhost:1", allowed: "*" },
    ])("in dev, a preflight from $name is allowed for $allowed", ({ origin, allowed }) =>
      Effect.gen(function* () {
        const response = yield* preflight(origin);
        assert.strictEqual(response.status, 204);
        assert.deepStrictEqual(corsOf(response), {
          allowOrigin: allowed,
          allowCredentials: allowed === "*" ? undefined : "true",
          varyOrigin: true,
        });
      }),
    );

    it.effect("in dev, a request without an origin still gets the wildcard, varied by origin", () =>
      Effect.gen(function* () {
        for (const response of [
          yield* preflight(undefined),
          yield* send("GET", AUTH_SESSION_PATH, {}),
        ]) {
          assert.deepStrictEqual(corsOf(response), {
            allowOrigin: "*",
            allowCredentials: undefined,
            varyOrigin: true,
          });
        }
      }),
    );

    it.effect("in dev, a page on another localhost port cannot read a cookie session", () =>
      Effect.gen(function* () {
        const session = yield* pairSession(STANDARD_AUTH_SCOPES);
        const read = yield* send("GET", AUTH_SESSION_PATH, {
          cookie: session.cookie,
          origin: "http://localhost:1",
        });
        assert.deepStrictEqual(corsOf(read), {
          allowOrigin: "*",
          allowCredentials: undefined,
          varyOrigin: true,
        });
        assert.deepInclude(yield* read.json, { authenticated: false });
        // The dev web origin reads the same session.
        const own = yield* send("GET", AUTH_SESSION_PATH, {
          cookie: session.cookie,
          origin: DEV_WEB_ORIGIN,
        });
        assert.strictEqual(corsOf(own).allowOrigin, DEV_WEB_ORIGIN);
        assert.deepInclude(yield* own.json, { authenticated: true });
      }),
    );
  });
});

describe("request traces", () => {
  // Read once the test ran: a server span records its URL when the request ends.
  const urls: Array<() => ReadonlyArray<unknown>> = [];
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      urls.push(() => [span.attributes.get("url.full"), span.attributes.get("url.query")]);
      return span;
    },
  });
  const layerTraced = loopbackWith().pipe(Layer.provide(Layer.succeed(Tracer.Tracer)(tracer)));
  it.layer(layerTraced, { excludeTestServices: true })((it) => {
    it.effect("never record a socket ticket", () =>
      Effect.gen(function* () {
        const origin = yield* serverOrigin;
        assert.strictEqual(yield* upgradeStatus(origin, socketQuery("secret-ticket"), {}), 401);
        const recorded = urls.flatMap((read) => read()).join("\n");
        assert.include(recorded, `${WS_TICKET_QUERY_PARAM}=`);
        assert.notInclude(recorded, "secret-ticket");
      }),
    );

    it.effect("leave health checks and the client's files untraced", () =>
      Effect.gen(function* () {
        const serverSpans = () => spans.filter((span) => span.kind === "server").length;
        for (const path of ["/health", "/favicon.svg", "/assets/index-Bx3_k9-Q.js"]) {
          const before = serverSpans();
          yield* send("GET", path, {});
          assert.strictEqual(serverSpans(), before, path);
        }
        const before = serverSpans();
        yield* send("GET", "/.well-known/toolspell/environment", {});
        assert.strictEqual(serverSpans(), before + 1);
      }),
    );

    // The socket's span lasts as long as the connection; a trace per call stays small.
    it.effect("an RPC call is its own trace, linked to its socket's", () =>
      Effect.gen(function* () {
        const client = yield* rpcClient({
          headers: { cookie: (yield* pairSession(STANDARD_AUTH_SCOPES)).cookie },
        });
        yield* client("server.getInfo", undefined);
        const call = spans.find((span) => span.name === "ws.rpc.server.getInfo");
        assert.isDefined(call);
        assert.isTrue(Option.isNone(call!.parent));
        const [link] = call!.links;
        assert.isDefined(link);
        assert.notStrictEqual(link!.span.traceId, call!.traceId);
        // The socket's request span, still open while the socket is.
        const socketSpan = link!.span as Tracer.NativeSpan;
        assert.strictEqual(socketSpan.kind, "server");
        assert.strictEqual(socketSpan.status._tag, "Started");
      }).pipe(Effect.scoped),
    );
  });
});

describe("socket keepalive", () => {
  // This server runs on the test clock, so a test moves its keepalive timer forward.
  it.layer(layerLoopback)((it) => {
    it.effect("a session's open socket closes when the session expires", () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const config = yield* ServerConfig.ServerConfig;
        const ttl = Duration.minutes(1);
        const { token } = yield* sessions.issue({
          subject: EnvironmentAuth.AUTH_SUBJECTS.pairingLink,
          method: "browser-session-cookie",
          scopes: STANDARD_AUTH_SCOPES,
          label: "test",
          ttl,
        });
        const { closed } = yield* openSocket({
          headers: { cookie: `${config.sessionCookieName}=${Redacted.value(token)}` },
        });
        yield* TestClock.adjust(ttl);
        yield* closed;
      }).pipe(Effect.scoped),
    );

    it.effect("a bearer token, and the tickets it minted, stop working when it expires", () =>
      Effect.gen(function* () {
        const ttl = Duration.minutes(1);
        const bearer = yield* bearerSession(STANDARD_AUTH_SCOPES, ttl);
        const ticket = yield* mintTicket({ authorization: bearer.authorization });
        yield* TestClock.adjust(ttl);
        const minted = yield* send("POST", TICKET_PATH, { authorization: bearer.authorization });
        assert.strictEqual(minted.status, 401);
        assert.strictEqual(yield* upgradeStatus(yield* serverOrigin, socketQuery(ticket), {}), 401);
      }),
    );

    it.effect("a ticket expires after five minutes", () =>
      Effect.gen(function* () {
        const bearer = yield* bearerSession(STANDARD_AUTH_SCOPES);
        const ticket = yield* mintTicket({ authorization: bearer.authorization });
        yield* TestClock.adjust(SessionStore.DEFAULT_WEBSOCKET_TICKET_TTL);
        assert.strictEqual(yield* upgradeStatus(yield* serverOrigin, socketQuery(ticket), {}), 401);
      }),
    );

    it.effect("a silent client still gets a frame each interval, so a proxy keeps it open", () =>
      Effect.gen(function* () {
        const { socket, closed } = yield* openSocket({
          headers: { cookie: (yield* pairSession(STANDARD_AUTH_SCOPES)).cookie },
        });
        const frames = yield* Queue.unbounded<unknown>();
        socket.addEventListener("message", (event) =>
          Queue.offerUnsafe(frames, JSON.parse(String(event.data))),
        );
        // Compressed frames arrive asynchronously, so each interval waits for its own frame.
        yield* TestClock.adjust(KEEPALIVE_INTERVAL);
        assert.deepStrictEqual(yield* Queue.take(frames), { _tag: "Pong" });
        yield* TestClock.adjust(KEEPALIVE_INTERVAL);
        assert.deepStrictEqual(yield* Queue.take(frames), { _tag: "Pong" });
        socket.close();
        yield* closed;
        assert.strictEqual(yield* Queue.size(frames), 0);
      }).pipe(Effect.scoped),
    );

    // Over many frame parts: 150 workspaces named in 400 UTF-8 bytes each. A command id answers the
    // same way every time, so each row sees the same 150.
    const createLargeSnapshot = Effect.flatMap(Orchestrator, (orchestrator) =>
      Effect.forEach(
        Array.from({ length: 150 }, (_, index) => index),
        (index) =>
          orchestrator.dispatch({
            type: "workspace.create",
            commandId: CommandId.make(`c-large-${index}`),
            workspaceId: WorkspaceId.make(`w-large-${index}`),
            name: "é€😀x".repeat(40),
          }),
        { discard: true },
      ),
    );

    it.effect.each([
      { name: "a client that asks for parts gets a large frame in parts", frameParts: true },
      { name: "a client that does not ask gets it whole", frameParts: false },
    ])("$name, with a keepalive only between whole frames", ({ frameParts }) =>
      Effect.gen(function* () {
        yield* createLargeSnapshot;
        const { socket } = yield* openSocket(
          { headers: { cookie: (yield* pairSession(STANDARD_AUTH_SCOPES)).cookie } },
          frameParts ? `&${SOCKET_FRAME_PARTS_QUERY_PARAM}=1` : "",
        );
        const messages = yield* Queue.unbounded<string>();
        socket.addEventListener("message", (event) =>
          Queue.offerUnsafe(messages, String(event.data)),
        );
        socket.send(
          JSON.stringify({
            _tag: "Request",
            id: "1",
            tag: "workspaces.subscribe",
            payload: {},
            headers: [],
          }),
        );
        yield* TestClock.adjust(KEEPALIVE_INTERVAL);

        // A keepalive glued onto pending parts would not parse.
        let parts = 0;
        let pending = "";
        const frames: Array<{ readonly _tag: string; readonly values?: ReadonlyArray<unknown> }> =
          [];
        while (frames.length < 2) {
          const message = yield* Queue.take(messages);
          if (message.startsWith("\u001e")) {
            parts += 1;
            pending += message.slice(1);
          } else {
            frames.push(JSON.parse(pending + message));
            pending = "";
          }
        }
        assert.strictEqual(parts > 0, frameParts);
        const chunk = frames.find((frame) => frame._tag === "Chunk");
        assert.deepStrictEqual(frames.map((frame) => frame._tag).toSorted(), ["Chunk", "Pong"]);
        const [snapshot] = (chunk?.values ?? []) as ReadonlyArray<{
          readonly type: string;
          readonly workspaces: ReadonlyArray<unknown>;
        }>;
        assert.strictEqual(snapshot?.type, "snapshot");
        assert.strictEqual(snapshot?.workspaces.length, 150);
      }).pipe(Effect.scoped),
    );
  });
});

describe("ready signal", () => {
  it.live("is sent once the origin serves requests and accepts the launcher's token", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      const announced = yield* Deferred.make<{ origin: string; exchangeStatus: number }>();
      const announce = (origin: string) =>
        HttpClientRequest.post(`${origin}${TOKEN_PATH}`).pipe(
          HttpClientRequest.bodyUrlParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: "launcher-token",
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          }),
          client.execute,
          Effect.orDie,
          Effect.flatMap((response) =>
            Deferred.succeed(announced, { origin, exchangeStatus: response.status }),
          ),
        );
      const server = layerServing(announce).pipe(
        Layer.provideMerge(
          layerServicesTest(FakeRunner.layer(), {
            bootstrapToken: Option.some(Redacted.make("launcher-token")),
          }),
        ),
      );
      const context = yield* Layer.build(server);
      const { origin, exchangeStatus } = yield* Deferred.await(announced);
      assert.strictEqual(exchangeStatus, 200);
      assert.strictEqual(origin, yield* serverOrigin.pipe(Effect.provide(context)));
    }).pipe(Effect.scoped),
  );
});

describe("client spans", () => {
  const recorded: Array<ClientSpanRecord> = [];
  const layerCollecting = loopbackWith().pipe(
    Layer.provide(
      Layer.effect(
        ClientTraces.ClientTraces,
        ClientTraces.make((records) => recorded.push(...records), Option.none()),
      ).pipe(Layer.provide(Layer.mergeAll(FetchHttpClient.layer, OtlpSerialization.layerJson))),
    ),
  );
  const exportRequest = (name: string, padding = 0) =>
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              scope: { name: "effect" },
              spans: [
                {
                  traceId: "a".repeat(32),
                  spanId: "b".repeat(16),
                  name,
                  kind: 1,
                  startTimeUnixNano: "1000000",
                  endTimeUnixNano: "2000000",
                  attributes: [{ key: "padding", value: { stringValue: " ".repeat(padding) } }],
                },
              ],
            },
          ],
        },
      ],
    });
  const post = (body: string, headers: Record<string, string>, chunked = false) =>
    Effect.flatMap(serverOrigin, (origin) =>
      HttpClientRequest.post(`${origin}${CLIENT_TRACES_PATH}`).pipe(
        HttpClientRequest.setHeaders(headers),
        chunked
          ? HttpClientRequest.bodyStream(Stream.make(new TextEncoder().encode(body)), {
              contentType: "application/json",
            })
          : HttpClientRequest.bodyText(body, "application/json"),
        HttpClient.execute,
      ),
    );

  it.layer(layerCollecting, { excludeTestServices: true })((it) => {
    it.effect("takes an operating session's spans, past the usual body cap", () =>
      Effect.gen(function* () {
        const { authorization } = yield* bearerSession(STANDARD_AUTH_SCOPES);
        // Over the 64 KiB every other route takes; a span batch may be that large.
        const body = exportRequest("web.render", MAX_REQUEST_BYTES);
        const response = yield* post(body, { authorization });
        // OTLP/HTTP's full success: 200 with an empty export response.
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(yield* response.json, {});
        assert.deepStrictEqual(
          recorded.map((record) => record.name),
          ["web.render"],
        );
      }),
    );

    it.effect.each([
      { name: "no credential", scopes: undefined, body: "valid", status: 401 },
      { name: "a read-only session", scopes: ["read"], body: "valid", status: 403 },
      {
        name: "a body that is no OTLP export",
        scopes: ["read", "operate"],
        body: "{}x",
        status: 400,
      },
      { name: "a body over the cap", scopes: ["read", "operate"], body: "huge", status: 413 },
      {
        name: "a chunked body over the cap",
        scopes: ["read", "operate"],
        body: "huge",
        chunked: true,
        status: 413,
      },
    ] as const)("refuses $name with $status", (row) =>
      Effect.gen(function* () {
        const before = recorded.length;
        const headers =
          row.scopes === undefined
            ? {}
            : { authorization: (yield* bearerSession(row.scopes)).authorization };
        const body =
          row.body === "valid"
            ? exportRequest("refused")
            : row.body === "huge"
              ? exportRequest("refused", CLIENT_TRACES_MAX_BYTES)
              : row.body;
        const response = yield* post(body, headers, "chunked" in row);
        assert.strictEqual(response.status, row.status);
        assert.strictEqual(recorded.length, before);
      }),
    );
  });
});
