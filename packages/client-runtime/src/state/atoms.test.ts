import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PROTOCOL_VERSION } from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";

import { CookieCredential } from "../authorization/credential.ts";
import {
  ConnectionIncompatibleError,
  ConnectionTransientError,
  ConnectionUnpairedError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { pairWithToken, presentConnection } from "./atoms.ts";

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

const environmentId = EnvironmentId.make("environment-test");
const prepared = (
  scopes: PreparedConnection["scopes"],
  pairable = true,
): Option.Option<PreparedConnection> =>
  Option.some({
    environmentId,
    httpBaseUrl: ORIGIN,
    socketUrl: `ws://toolspell.test:3883/ws?protocol=${PROTOCOL_VERSION}`,
    scopes,
    pairable,
    serverVersion: "1.2.3",
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Test server",
      httpBaseUrl: ORIGIN,
      wsBaseUrl: "ws://toolspell.test:3883/",
      credential: new CookieCredential(),
    }),
  });
const state = (
  phase: SupervisorConnectionState["phase"],
  lastFailure: SupervisorConnectionState["lastFailure"] = null,
): SupervisorConnectionState => ({ phase, attempt: 1, generation: 1, lastFailure, retryAt: null });
const connecting = { access: { status: "connecting" }, connection: "connecting" } as const;
const unavailable = new ConnectionTransientError({ environmentId, reason: "endpoint-unavailable" });

describe("presentConnection", () => {
  it("keeps the app on screen through a reconnect, and the same answer keeps its identity", () => {
    const connected = presentConnection(connecting, state("connected"), prepared(["read"]));
    assert.deepStrictEqual(connected, {
      access: { status: "paired", scopes: ["read"], pairable: true },
      connection: "connected",
    });
    const lost = presentConnection(connected, state("backoff", unavailable), Option.none());
    assert.strictEqual(lost.access, connected.access);
    assert.strictEqual(lost.connection, "reconnecting");
    const back = presentConnection(lost, state("connected"), prepared(["read"]));
    assert.strictEqual(back.access, connected.access);
    const unpairable = presentConnection(back, state("connected"), prepared(["read"], false));
    assert.deepStrictEqual(unpairable.access, {
      status: "paired",
      scopes: ["read"],
      pairable: false,
    });
  });

  it.each([
    { name: "a first attempt", phase: "connecting", failure: null, status: "connecting" },
    {
      name: "a retry after a failure",
      phase: "connecting",
      failure: unavailable,
      status: "unreachable",
    },
    { name: "a backoff", phase: "backoff", failure: unavailable, status: "unreachable" },
    {
      name: "no session",
      phase: "blocked",
      failure: new ConnectionUnpairedError({ environmentId, pairable: true }),
      status: "unpaired",
    },
    {
      name: "another protocol",
      phase: "blocked",
      failure: new ConnectionIncompatibleError({ environmentId, serverProtocolVersion: 2 }),
      status: "incompatible",
    },
  ] as const)("shows $name before any session as $status", (row) => {
    const view = presentConnection(connecting, state(row.phase, row.failure), Option.none());
    assert.strictEqual(view.access.status, row.status);
  });

  it("leaves the app when the server stops knowing this device", () => {
    const connected = presentConnection(connecting, state("connected"), prepared(["read"]));
    const revoked = presentConnection(
      connected,
      state("blocked", new ConnectionUnpairedError({ environmentId, pairable: true })),
      Option.none(),
    );
    assert.strictEqual(revoked.access.status, "unpaired");
  });

  it("leaves the app after a sign-out until a newer session answers", () => {
    const connected = presentConnection(connecting, state("connected"), prepared(["read"]));
    const signedOut = presentConnection(connected, state("connected"), prepared(["read"]), 1);
    assert.strictEqual(signedOut.access.status, "connecting");
    const lost = presentConnection(signedOut, state("backoff"), Option.none(), 1);
    assert.strictEqual(lost.access.status, "connecting");
    const next = { ...state("connected"), generation: 2 };
    const back = presentConnection(lost, next, prepared(["read"]), 1);
    assert.strictEqual(back.access.status, "paired");
  });

  it.each([
    ["unpaired", new ConnectionUnpairedError({ environmentId, pairable: true })],
    ["incompatible", new ConnectionIncompatibleError({ environmentId, serverProtocolVersion: 2 })],
  ] as const)("keeps the %s screen while a retry checks again", (status, failure) => {
    const blocked = presentConnection(connecting, state("blocked", failure), Option.none());
    const checking = presentConnection(blocked, state("connecting"), Option.none());
    assert.strictEqual(checking, blocked);
    assert.strictEqual(checking.access.status, status);
    const down = presentConnection(checking, state("backoff", unavailable), Option.none());
    assert.strictEqual(down.access.status, "unreachable");
  });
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
