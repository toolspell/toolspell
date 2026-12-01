// Adapted from T3 Code (MIT): apps/server/src/auth/SessionStore.test.ts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type AuthSessionId, STANDARD_AUTH_SCOPES } from "@toolspell/contracts";
import { secretTokenPrefix } from "@toolspell/shared/secretToken";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as FakeRunner from "../runners/FakeRunner.ts";
import { layerAuth } from "../server.ts";
import { layerServicesTest } from "../testkit.ts";
import {
  DEFAULT_SESSION_TTL,
  DEFAULT_WEBSOCKET_TICKET_TTL,
  MAX_SPENT_TICKETS,
  SessionStore,
} from "./SessionStore.ts";

const PREFIX = secretTokenPrefix("sess");

const browserSession = {
  subject: "one-time-token",
  method: "browser-session-cookie",
  scopes: STANDARD_AUTH_SCOPES,
  label: "Laptop",
} as const;

const failureReason = (token: string) =>
  Effect.flatMap(SessionStore, (sessions) => sessions.verify(token)).pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

// A fresh database per test, so listings see only that test's sessions.
const layer = layerServicesTest(FakeRunner.layer());

describe("session tokens", () => {
  it.effect("are signed claims behind a recognizable prefix, and verify to their session", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const issued = yield* sessions.issue(browserSession);
      const token = Redacted.value(issued.token);
      // naming-allow: the session token format
      assert.match(token, /^tspell_sess_[\w-]+\.[\w-]+$/);
      const verified = yield* sessions.verify(token);
      assert.deepInclude(verified, {
        id: issued.session.id,
        subject: "one-time-token",
        method: "browser-session-cookie",
        scopes: STANDARD_AUTH_SCOPES,
      });
      assert.strictEqual(
        verified.expiresAt - verified.createdAt,
        Duration.toMillis(DEFAULT_SESSION_TTL),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stop working once revoked, and a second revoke reports nothing to do", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const issued = yield* sessions.issue(browserSession);
      assert.isTrue(yield* sessions.revoke(issued.session.id));
      assert.isFalse(yield* sessions.revoke(issued.session.id));
      assert.strictEqual(yield* failureReason(Redacted.value(issued.token)), "inactive");
      assert.notInclude(
        (yield* sessions.listActive).map(({ id }) => id),
        issued.session.id,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("expire with their session", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      // Short: the clock jump also runs every background loop of the server's services.
      const issued = yield* sessions.issue({ ...browserSession, ttl: Duration.minutes(5) });
      yield* TestClock.adjust(Duration.minutes(5));
      assert.strictEqual(yield* failureReason(Redacted.value(issued.token)), "expired");
      assert.deepStrictEqual(yield* sessions.listActive, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("of a renewable session expire before the session does", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const issued = yield* sessions.issue({
        ...browserSession,
        ttl: Duration.hours(1),
        renewalWindow: Duration.days(30),
      });
      yield* TestClock.adjust(Duration.hours(1));
      assert.strictEqual(yield* failureReason(Redacted.value(issued.token)), "expired");
      // The session stays live for a renewal within its window.
      assert.deepStrictEqual(
        (yield* sessions.listActive).map(({ id }) => id),
        [issued.session.id],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      name: "a token without the prefix",
      tamper: (token: string) => token.slice(PREFIX.length),
      reason: "malformed",
    },
    {
      name: "a token with a third part",
      tamper: (token: string) => `${token}.x`,
      reason: "malformed",
    },
    {
      name: "claims someone rewrote",
      tamper: (token: string) => {
        const [payload = "", signature] = token.slice(PREFIX.length).split(".");
        const claims = JSON.parse(Result.getOrThrow(Base64Url.decodeString(payload)));
        const forged = Base64Url.encode(JSON.stringify({ ...claims, sub: "desktop-bootstrap" }));
        return `${PREFIX}${forged}.${signature}`;
      },
      reason: "signature",
    },
    {
      name: "a changed signature",
      tamper: (token: string) => `${token.slice(0, -4)}AAAA`,
      reason: "signature",
    },
  ] as const)("rejects $name", ({ tamper, reason }) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const issued = yield* sessions.issue(browserSession);
      assert.strictEqual(yield* failureReason(tamper(Redacted.value(issued.token))), reason);
    }).pipe(Effect.provide(layer)),
  );
});

describe("replacing a session", () => {
  it.effect("ends the live ones of the same subject and method, and their sockets with them", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const desktop = {
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: STANDARD_AUTH_SCOPES,
        label: "Desktop",
        replaceActiveForSubjectAndMethod: true,
      } as const;
      const first = yield* sessions.issue(desktop);
      const sameSubjectCookie = yield* sessions.issue({
        ...browserSession,
        subject: desktop.subject,
      });
      const awaitInvalidation = yield* sessions.watchInvalidations;
      const firstEnded = yield* Deferred.make<void>();
      yield* awaitInvalidation(first.session).pipe(
        Effect.andThen(Deferred.succeed(firstEnded, undefined)),
        Effect.forkScoped,
      );

      const second = yield* sessions.issue(desktop);
      yield* Deferred.await(firstEnded);
      assert.strictEqual(yield* failureReason(Redacted.value(first.token)), "inactive");
      assert.sameMembers(
        (yield* sessions.listActive).map(({ id }) => id),
        [sameSubjectCookie.session.id, second.session.id],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

const ticketFailure = (ticket: string, audience = "rpc") =>
  Effect.flatMap(SessionStore, (sessions) => sessions.verifyWebSocketTicket(ticket, audience)).pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("WebSocket tickets", () => {
  it.effect("open their session once, within five minutes", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const { session } = yield* sessions.issue(browserSession);
      const issued = yield* sessions.issueWebSocketTicket(session.id, { audience: "rpc" });
      const ticket = Redacted.value(issued.ticket);
      assert.strictEqual(issued.expiresAt, Duration.toMillis(DEFAULT_WEBSOCKET_TICKET_TTL));
      assert.strictEqual((yield* sessions.verifyWebSocketTicket(ticket, "rpc")).id, session.id);
      // Seen once, a ticket in a log or a proxy's history opens nothing.
      assert.strictEqual(yield* ticketFailure(ticket), "replayed");

      const unused = yield* sessions.issueWebSocketTicket(session.id, { audience: "rpc" });
      yield* TestClock.adjust(DEFAULT_WEBSOCKET_TICKET_TTL);
      assert.strictEqual(yield* ticketFailure(Redacted.value(unused.ticket)), "expired");
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      name: "a ticket for another route",
      ticket: (sessions: SessionStore["Service"], id: AuthSessionId) =>
        sessions
          .issueWebSocketTicket(id, { audience: "media" })
          .pipe(Effect.map(({ ticket }) => ticket)),
      reason: "audience",
    },
    {
      name: "a changed signature",
      ticket: (sessions: SessionStore["Service"], id: AuthSessionId) =>
        sessions
          .issueWebSocketTicket(id, { audience: "rpc" })
          .pipe(
            Effect.map(({ ticket }) => Redacted.make(`${Redacted.value(ticket).slice(0, -4)}AAAA`)),
          ),
      reason: "signature",
    },
    {
      name: "a ticket of a revoked session",
      ticket: (sessions: SessionStore["Service"], id: AuthSessionId) =>
        sessions.issueWebSocketTicket(id, { audience: "rpc" }).pipe(
          Effect.tap(() => sessions.revoke(id)),
          Effect.map(({ ticket }) => ticket),
        ),
      reason: "inactive",
    },
    {
      // Signed with the same key: only the claims' kind tells them apart.
      name: "a session token without its prefix",
      ticket: (sessions: SessionStore["Service"]) =>
        sessions
          .issue(browserSession)
          .pipe(
            Effect.map(({ token }) => Redacted.make(Redacted.value(token).slice(PREFIX.length))),
          ),
      reason: "claims",
    },
  ] as const)("refuse $name", ({ ticket, reason }) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const { session } = yield* sessions.issue(browserSession);
      const presented = yield* ticket(sessions, session.id);
      assert.strictEqual(yield* ticketFailure(Redacted.value(presented)), reason);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a full replay record drops every expired ticket before it refuses one", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const { session } = yield* sessions.issue(browserSession);
      const spend = (ttl?: Duration.Duration) =>
        sessions
          .issueWebSocketTicket(session.id, { audience: "rpc", ...(ttl ? { ttl } : {}) })
          .pipe(
            Effect.flatMap(({ ticket }) =>
              sessions.verifyWebSocketTicket(Redacted.value(ticket), "rpc"),
            ),
          );
      // Spent first, it expires last: the record is in spend order, not expiry order.
      yield* spend(Duration.minutes(10));
      yield* Effect.repeat(spend(), { times: MAX_SPENT_TICKETS - 2 });
      yield* TestClock.adjust(DEFAULT_WEBSOCKET_TICKET_TTL);
      yield* spend();
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never pass as a session token", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore;
      const { session } = yield* sessions.issue(browserSession);
      const { ticket } = yield* sessions.issueWebSocketTicket(session.id, { audience: "rpc" });
      assert.strictEqual(yield* failureReason(`${PREFIX}${Redacted.value(ticket)}`), "claims");
    }).pipe(Effect.provide(layer)),
  );
});

describe("the signing key", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("outlives a restart, and stays behind when the database is copied", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeAt = Effect.fn("test.homeAt")(function* (prefix: string) {
          const homeDir = yield* fs.makeTempDirectoryScoped({ prefix });
          const stateDir = path.join(homeDir, "userdata");
          const config = {
            homeDir,
            stateDir,
            databasePath: path.join(stateDir, "state.sqlite"),
            secretsDir: path.join(stateDir, "secrets"),
          };
          return {
            config,
            run: <A, E>(effect: Effect.Effect<A, E, SessionStore>) =>
              effect.pipe(
                // Fresh, so each run is a new start of the home.
                Effect.provide(
                  Layer.fresh(layerAuth).pipe(Layer.provide(ServerConfig.layerTest(config))),
                ),
              ),
          };
        });
        const original = yield* homeAt("toolspell-session-original-");
        const token = yield* original.run(
          Effect.flatMap(SessionStore, (sessions) => sessions.issue(browserSession)).pipe(
            Effect.map((issued) => Redacted.value(issued.token)),
          ),
        );
        // A new start of the same home reads the same key.
        yield* original.run(Effect.flatMap(SessionStore, (sessions) => sessions.verify(token)));

        // A restart forgets which tickets were spent, so it refuses the earlier run's.
        const ticket = yield* original.run(
          Effect.gen(function* () {
            const sessions = yield* SessionStore;
            const session = yield* sessions.verify(token);
            const issued = yield* sessions.issueWebSocketTicket(session.id, { audience: "rpc" });
            yield* sessions.verifyWebSocketTicket(Redacted.value(issued.ticket), "rpc");
            return Redacted.value(issued.ticket);
          }),
        );
        assert.strictEqual(yield* original.run(ticketFailure(ticket)), "restarted");

        const copy = yield* homeAt("toolspell-session-copy-");
        yield* fs.makeDirectory(copy.config.stateDir, { recursive: true });
        yield* fs.copyFile(original.config.databasePath, copy.config.databasePath);
        const reason = yield* copy.run(failureReason(token));
        assert.strictEqual(reason, "signature");
      }).pipe(Effect.scoped),
    );
  });
});
