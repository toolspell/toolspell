import { assert, describe, it } from "@effect/vitest";
import { PROTOCOL_VERSION } from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { pairWithToken, readAccess } from "./atoms.ts";

const ORIGIN = "http://toolspell.test:3883/";

/** Answers each request by its path, as a server would, and records what the client asked. */
const fakeServer = (routes: Record<string, Response>) => {
  const requests: Array<string> = [];
  const layer = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        requests.push(`${request.method} ${url.pathname}`);
        const response = routes[url.pathname] ?? new Response(null, { status: 404 });
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  return { layer, requests };
};

const health = (protocolVersion: number) =>
  Response.json({ ok: true, version: "1.2.3", protocolVersion });

describe("access check", () => {
  it.effect.each([
    {
      name: "a paired session",
      protocolVersion: PROTOCOL_VERSION,
      session: { authenticated: true, scopes: ["read", "operate"] },
      access: { status: "paired", scopes: ["read", "operate"] },
      requests: ["GET /health", "GET /api/auth/session"],
    },
    {
      name: "no session",
      protocolVersion: PROTOCOL_VERSION,
      session: { authenticated: false, scopes: [] },
      access: { status: "unpaired" },
      requests: ["GET /health", "GET /api/auth/session"],
    },
    {
      name: "a server on another protocol",
      protocolVersion: PROTOCOL_VERSION + 1,
      session: { authenticated: true, scopes: ["read"] },
      access: { status: "incompatible" },
      requests: ["GET /health"],
    },
  ] as const)("reads $name as $access.status", (row) =>
    Effect.gen(function* () {
      const server = fakeServer({
        "/health": health(row.protocolVersion),
        "/api/auth/session": Response.json(row.session),
      });
      const access = yield* readAccess(ORIGIN).pipe(Effect.provide(server.layer));
      assert.deepStrictEqual(access, row.access);
      assert.deepStrictEqual(server.requests, [...row.requests]);
    }),
  );

  it.effect("fails when the server does not answer its health check", () =>
    Effect.gen(function* () {
      const server = fakeServer({ "/health": new Response(null, { status: 503 }) });
      const error = yield* readAccess(ORIGIN).pipe(Effect.provide(server.layer), Effect.flip);
      assert.strictEqual(error._tag, "HttpClientError");
    }),
  );
});

describe("pairing", () => {
  it.effect("posts the token and returns the new session's scopes", () =>
    Effect.gen(function* () {
      const server = fakeServer({
        "/api/auth/pair": Response.json({ authenticated: true, scopes: ["read"] }),
      });
      const session = yield* pairWithToken(ORIGIN, "pairing-token").pipe(
        Effect.provide(server.layer),
      );
      assert.deepStrictEqual(session, { authenticated: true, scopes: ["read"] });
      assert.deepStrictEqual(server.requests, ["POST /api/auth/pair"]);
    }),
  );

  it.effect.each([
    {
      name: "a used or expired link",
      response: Response.json(
        {
          _tag: "EnvironmentHttpUnauthorizedError",
          message: "This pairing link is invalid, expired or already used.",
        },
        { status: 401 },
      ),
      message: "This pairing link is invalid, expired or already used.",
    },
    {
      name: "a foreign origin",
      response: Response.json(
        {
          _tag: "EnvironmentHttpForbiddenError",
          message: "Requests from other origins are not allowed.",
        },
        { status: 403 },
      ),
      message: "Requests from other origins are not allowed.",
    },
    {
      name: "a status the API does not declare",
      response: new Response(null, { status: 400 }),
      message: "Pairing failed.",
    },
  ])("a refusal for $name carries the message the pairing screen shows", (row) =>
    Effect.gen(function* () {
      const server = fakeServer({ "/api/auth/pair": row.response });
      const error = yield* pairWithToken(ORIGIN, "pairing-token").pipe(
        Effect.provide(server.layer),
        Effect.flip,
      );
      assert.strictEqual(error.message, row.message);
    }),
  );
});
