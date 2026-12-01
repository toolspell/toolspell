// Adapted from T3 Code (MIT): apps/server/src/auth/EnvironmentAuth.test.ts.
import { assert, describe, it } from "@effect/vitest";
import { ALL_AUTH_SCOPES, STANDARD_AUTH_SCOPES } from "@toolspell/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as TestConsole from "effect/testing/TestConsole";
import { HttpServerRequest } from "effect/http";

import { ServerConfig } from "../config.ts";
import * as FakeRunner from "../runners/FakeRunner.ts";
import { layerStartupAccess } from "../server.ts";
import { layerServicesTest } from "../testkit.ts";
import { AUTH_SUBJECTS, EnvironmentAuth, isSelfRenewing } from "./EnvironmentAuth.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import { DEFAULT_SESSION_TTL, SessionStore } from "./SessionStore.ts";

const layer = layerServicesTest(FakeRunner.layer());
const layerDesktop = layerServicesTest(FakeRunner.layer(), {
  mode: "desktop",
  bootstrapToken: Option.some(Redacted.make("launcher-token")),
});

describe("pairing", () => {
  it.effect("a link opens a browser session with its scopes, for its subject, once", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const grant = yield* auth.createPairingGrant({
        scopes: STANDARD_AUTH_SCOPES,
        subject: AUTH_SUBJECTS.pairingLink,
      });
      const paired = yield* auth.pair(grant.token, "Laptop", undefined);
      assert.deepInclude(paired.session, {
        subject: AUTH_SUBJECTS.pairingLink,
        method: "browser-session-cookie",
        scopes: STANDARD_AUTH_SCOPES,
        label: "Laptop",
      });
      const reused = yield* Effect.flip(auth.pair(grant.token, "Someone else", undefined));
      assert.strictEqual(reused._tag, "PairingFailedError");
      assert.deepStrictEqual(
        (yield* auth.listSessions).map(({ id }) => id),
        [paired.session.id],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pairing again ends the browser's earlier session, and its sockets", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const link = () =>
        auth.createPairingGrant({
          scopes: STANDARD_AUTH_SCOPES,
          subject: AUTH_SUBJECTS.pairingLink,
        });
      const first = yield* auth.pair((yield* link()).token, "Laptop", undefined);
      const second = yield* auth.pair((yield* link()).token, "Laptop", Redacted.value(first.token));
      // A stale cookie, such as one already revoked, pairs like no cookie.
      const third = yield* auth.pair((yield* link()).token, "Laptop", Redacted.value(first.token));
      assert.sameMembers(
        (yield* auth.listSessions).map(({ id }) => id),
        [second.session.id, third.session.id],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the desktop's token pairs repeatedly as an admin, keeping one browser session", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      for (const label of ["Desktop", "Desktop after a reload"]) {
        const desktop = yield* auth.pair("launcher-token", label, undefined);
        assert.deepInclude(desktop.session, {
          subject: AUTH_SUBJECTS.desktop,
          method: "browser-session-cookie",
          scopes: ALL_AUTH_SCOPES,
        });
      }
      assert.deepStrictEqual(
        (yield* auth.listSessions).map(({ label }) => label),
        ["Desktop after a reload"],
      );
    }).pipe(Effect.provide(layerDesktop)),
  );

  it.effect.each([
    { policy: "loopback-browser", mode: "web", host: "127.0.0.1", links: true },
    { policy: "remote-reachable", mode: "web", host: "0.0.0.0", links: true },
    { policy: "remote-reachable", mode: "desktop", host: "0.0.0.0", links: true },
    { policy: "desktop-managed-local", mode: "desktop", host: "127.0.0.1", links: false },
  ] as const)("a $mode server under $policy takes pairing links: $links", (row) =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const created = yield* Effect.result(
        auth.createPairingGrant({
          scopes: STANDARD_AUTH_SCOPES,
          subject: AUTH_SUBJECTS.pairingLink,
        }),
      );
      assert.strictEqual(Result.isSuccess(created), row.links);
      // A link from an earlier run of the home under another policy.
      const grants = yield* PairingGrantStore.PairingGrantStore;
      const link = () =>
        grants
          .issue({
            method: "one-time-token",
            subject: AUTH_SUBJECTS.pairingLink,
            scopes: STANDARD_AUTH_SCOPES,
          })
          .pipe(Effect.map(({ token }) => token));
      const paired = yield* Effect.result(auth.pair(yield* link(), "Laptop", undefined));
      const exchanged = yield* Effect.result(exchange(yield* link()));
      const outcome = (result: Result.Result<unknown, { readonly _tag: string }>) =>
        Result.isFailure(result) ? result.failure._tag : "granted";
      assert.deepStrictEqual(
        [outcome(created), outcome(paired), outcome(exchanged)],
        Array(3).fill(row.links ? "granted" : "PairingLinksDisabledError"),
      );
      // A refused link stays unspent, so a later run that takes links still can.
      assert.strictEqual((yield* auth.listPairingGrants).length, row.links ? 1 : 2);
      // The desktop app signs in under every policy it runs under.
      if (row.mode === "desktop") yield* exchange("launcher-token");
      // Only a server its starter signs in to prints an admin link; the desktop app signs itself in.
      yield* Layer.build(layerStartupAccess);
      const printed = (yield* TestConsole.logLines).some((line) =>
        String(line).includes("pairingUrl:"),
      );
      assert.strictEqual(printed, row.mode === "web");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerServicesTest(FakeRunner.layer(), {
          mode: row.mode,
          host: row.host,
          bootstrapToken:
            row.mode === "desktop" ? Option.some(Redacted.make("launcher-token")) : Option.none(),
        }),
      ),
    ),
  );

  it.effect("listings show the startup link too, so it can be revoked", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      yield* auth.createPairingGrant({ scopes: ALL_AUTH_SCOPES, subject: AUTH_SUBJECTS.startup });
      yield* auth.createPairingGrant({
        scopes: STANDARD_AUTH_SCOPES,
        subject: AUTH_SUBJECTS.pairingLink,
      });
      assert.sameMembers(
        (yield* auth.listPairingGrants).map(({ subject }) => subject),
        [AUTH_SUBJECTS.startup, AUTH_SUBJECTS.pairingLink],
      );
    }).pipe(Effect.provide(layer)),
  );
});

const requestWith = (headers: Record<string, string>) =>
  HttpServerRequest.fromWeb(new Request("http://localhost/api/auth/session", { headers }));

describe("request credentials", () => {
  it.effect.each([
    { name: "a valid bearer token", cookie: "none", authenticated: true, warned: false },
    { name: "a stale cookie beside it", cookie: "stale", authenticated: true, warned: false },
    {
      name: "a foreign page's cookie beside it",
      cookie: "foreign",
      authenticated: true,
      warned: false,
    },
    {
      name: "a stale cookie alone",
      cookie: "stale",
      bearer: false,
      authenticated: false,
      warned: true,
    },
  ] as const)("$name authenticates: $authenticated", (row) =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const sessions = yield* SessionStore;
      const config = yield* ServerConfig;
      const { token } = yield* sessions.issue({
        subject: AUTH_SUBJECTS.pairingLink,
        method: "bearer-access-token",
        scopes: STANDARD_AUTH_SCOPES,
        label: "test",
      });
      const warnings: Array<unknown> = [];
      const request = requestWith({
        ...("bearer" in row ? {} : { authorization: `Bearer ${Redacted.value(token)}` }),
        ...(row.cookie === "none" ? {} : { cookie: `${config.sessionCookieName}=forged` }),
        ...(row.cookie === "foreign" ? { origin: "http://localhost:1" } : {}),
      });
      const status = yield* auth.getSessionStatus(request).pipe(
        Effect.provide(
          Logger.layer([Logger.make(({ message }) => warnings.push(message))], {
            mergeWithExisting: false,
          }),
        ),
      );
      assert.strictEqual(status.authenticated, row.authenticated);
      assert.strictEqual(warnings.length > 0, row.warned);
    }).pipe(Effect.provide(layer)),
  );
});

const exchange = (token: string, scope?: string) =>
  Effect.flatMap(EnvironmentAuth, (auth) => auth.exchangeToken({ token, label: "Phone", scope }));

describe("token exchange", () => {
  it.effect("spends a link for a bearer session, keeping the scopes asked for", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const link = () =>
        auth.createPairingGrant({
          scopes: STANDARD_AUTH_SCOPES,
          subject: AUTH_SUBJECTS.pairingLink,
        });
      const { token } = yield* link();
      const result = yield* exchange(token);
      assert.deepInclude(result, {
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: Duration.toSeconds(DEFAULT_SESSION_TTL),
        scope: "read operate",
      });
      assert.strictEqual((yield* Effect.flip(exchange(token)))._tag, "PairingFailedError");

      const narrowed = yield* exchange((yield* link()).token, "read");
      assert.strictEqual(narrowed.scope, "read");
      const session = (yield* auth.listSessions).find(({ scopes }) => scopes.length === 1);
      assert.deepInclude(session, {
        method: "bearer-access-token",
        label: "Phone",
        scopes: ["read"],
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("drops scope names it does not know, as a newer client may send", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const { token } = yield* auth.createPairingGrant({
        scopes: STANDARD_AUTH_SCOPES,
        subject: AUTH_SUBJECTS.pairingLink,
      });
      assert.strictEqual((yield* exchange(token, "read from-a-newer-server")).scope, "read");
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    { name: "only unknown scopes", scope: "from-a-newer-server", reason: "unknown" },
    { name: "a scope the link does not grant", scope: "admin", reason: "not-granted" },
  ] as const)("refuses $name and leaves the link unspent", ({ scope, reason }) =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const { token } = yield* auth.createPairingGrant({
        scopes: STANDARD_AUTH_SCOPES,
        subject: AUTH_SUBJECTS.pairingLink,
      });
      const error = yield* Effect.flip(exchange(token, scope));
      assert.deepInclude(error, { _tag: "TokenScopeError", reason });
      yield* exchange(token);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("for the desktop app ends its earlier bearer session, not its browser one", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const window = yield* auth.pair("launcher-token", "Desktop window", undefined);
      yield* exchange("launcher-token");
      yield* exchange("launcher-token");
      const desktop = (yield* auth.listSessions).filter(
        ({ subject }) => subject === AUTH_SUBJECTS.desktop,
      );
      assert.deepStrictEqual(desktop.map(({ method }) => method).sort(), [
        "bearer-access-token",
        "browser-session-cookie",
      ]);
      assert.include(
        desktop.map(({ id }) => id),
        window.session.id,
      );
    }).pipe(Effect.provide(layerDesktop)),
  );
});

describe("session renewal", () => {
  it.each([
    { name: "a pairing link with a proof key", grant: "pairingLink", jkt: "key", renews: true },
    { name: "a pairing link without one", grant: "pairingLink", jkt: undefined, renews: false },
    { name: "the startup link", grant: "startup", jkt: "key", renews: false },
    { name: "the desktop app", grant: "desktop", jkt: "key", renews: false },
    { name: "the CLI", grant: "cli", jkt: "key", renews: false },
  ] as const)("a session from $name renews itself: $renews", ({ grant, jkt, renews }) => {
    const method = grant === "desktop" ? "desktop-bootstrap" : "one-time-token";
    assert.strictEqual(isSelfRenewing({ method, subject: AUTH_SUBJECTS[grant] }, jkt), renews);
  });
});
