// Adapted from T3 Code (MIT): apps/desktop/src/backend/DesktopLocalEnvironmentAuth.test.ts.
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopLocalEnvironmentAuth from "./DesktopLocalEnvironmentAuth.ts";

const BACKEND = { httpBaseUrl: "http://127.0.0.1:3884/", wsBaseUrl: "ws://127.0.0.1:3884/" };

const issued = (count: number) =>
  Response.json({
    access_token: `bearer-${count}`,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "Bearer",
    expires_in: 2_592_000,
    scope: "read operate admin",
  });

/**
 * The service on a server double that answers the nth exchange with `answer(n)`. `exchanges`
 * gets each one's URL and the bootstrap token it presented, derived from the ready run and the
 * clock. `onDerive` runs as the service derives a token, before it reads the run's secret.
 */
const makeAuth = (
  answer: (count: number) => Response = issued,
  onDerive: (exited: Effect.Effect<void>) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const exchanges = yield* Queue.unbounded<string>();
    let count = 0;
    let runs = 0;
    let readyRun = Option.none<number>();
    const server = HttpClient.make((request) =>
      Effect.sync(() => {
        count += 1;
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const token = new URLSearchParams(body).get("subject_token");
        Queue.offerUnsafe(exchanges, `${request.url} with ${token}`);
        return HttpClientResponse.fromWeb(request, answer(count));
      }),
    );
    const state = Context.get(yield* Layer.build(DesktopState.layer), DesktopState.DesktopState);
    const exited = Effect.suspend(() => {
      readyRun = Option.none();
      return SubscriptionRef.set(state.readyBackend, Option.none());
    });
    const context = yield* Layer.build(
      DesktopLocalEnvironmentAuth.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopState.DesktopState, state),
            Layer.succeed(HttpClient.HttpClient, server),
            Layer.mock(DesktopBackendManager.DesktopBackendManager, {
              currentBootstrapToken: Effect.suspend(() => onDerive(exited)).pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.map((now) =>
                  Option.map(readyRun, (run) => Redacted.make(`bootstrap-${run}-at-${now}`)),
                ),
              ),
            }),
          ),
        ),
      ),
    );
    const auth = Context.get(context, DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth);
    const token = (refused?: string) =>
      auth.getBearerToken(Option.fromUndefinedOr(refused)).pipe(Effect.map(Redacted.value));
    return {
      token,
      exchanges,
      ready: Effect.suspend(() => {
        runs += 1;
        readyRun = Option.some(runs);
        return SubscriptionRef.set(state.readyBackend, Option.some(BACKEND));
      }),
      exited,
    };
  });

const EXCHANGE = `${BACKEND.httpBaseUrl}oauth/token`;

describe("DesktopLocalEnvironmentAuth", () => {
  it.effect("waits for a ready run, then exchanges once for every caller", () =>
    Effect.gen(function* () {
      const server = yield* makeAuth();
      const both = yield* Effect.all([server.token(), server.token()], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      assert.isTrue(Option.isNone(yield* Queue.poll(server.exchanges)));
      yield* server.ready;
      assert.deepStrictEqual(yield* Fiber.join(both), ["bearer-1", "bearer-1"]);
      // The credential is derived at the exchange, not when the window first asked.
      assert.deepStrictEqual(yield* Queue.clear(server.exchanges), [
        `${EXCHANGE} with bootstrap-1-at-60000`,
      ]);
    }),
  );

  it.effect("keeps its token across restarts, and exchanges again only for a refused one", () =>
    Effect.gen(function* () {
      const server = yield* makeAuth();
      yield* server.ready;
      assert.strictEqual(yield* server.token(), "bearer-1");
      // A restarted server keeps its sessions, and a reload asks again: one session either way.
      // Between runs even the cached token waits, so the window can wait on it for the server.
      yield* server.exited;
      const reloaded = yield* server.token().pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(reloaded.pollUnsafe());
      yield* server.ready;
      assert.strictEqual(yield* Fiber.join(reloaded), "bearer-1");
      // A token already replaced is not the server's answer to the current one.
      assert.strictEqual(yield* server.token("bearer-0"), "bearer-1");
      assert.strictEqual(yield* Queue.size(server.exchanges), 1);
      assert.strictEqual(yield* server.token("bearer-1"), "bearer-2");

      // A refusal while the server restarts waits for the next ready run.
      yield* server.exited;
      const renewed = yield* server.token("bearer-2").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Queue.size(server.exchanges), 2);
      yield* server.ready;
      assert.strictEqual(yield* Fiber.join(renewed), "bearer-3");
      assert.strictEqual(yield* Queue.size(server.exchanges), 3);
    }),
  );

  it.effect("sends nothing for a run that ends as the token is derived", () =>
    Effect.gen(function* () {
      let derived = 0;
      const server = yield* makeAuth(issued, (exited) =>
        Effect.suspend(() => (++derived === 1 ? exited : Effect.void)),
      );
      yield* server.ready;
      const token = yield* server.token().pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(Option.isNone(yield* Queue.poll(server.exchanges)));
      yield* server.ready;
      assert.strictEqual(yield* Fiber.join(token), "bearer-1");
      assert.deepStrictEqual(yield* Queue.clear(server.exchanges), [
        `${EXCHANGE} with bootstrap-2-at-10000`,
      ]);
    }),
  );

  it.effect("tries again while the server is too busy to answer", () =>
    Effect.gen(function* () {
      const server = yield* makeAuth((count) =>
        count <= 2 ? new Response(null, { status: 503 }) : issued(count),
      );
      yield* server.ready;
      const token = yield* server.token().pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Fiber.join(token), "bearer-3");
    }),
  );

  it.effect("fails when the server refuses the credential, and caches nothing", () =>
    Effect.gen(function* () {
      const server = yield* makeAuth((count) =>
        count === 1
          ? Response.json(
              { _tag: "EnvironmentHttpUnauthorizedError", message: "Invalid credential." },
              { status: 401 },
            )
          : issued(count),
      );
      yield* server.ready;
      const error = yield* Effect.flip(server.token());
      assert.strictEqual(error.message, "The desktop app could not sign in to its server.");
      assert.strictEqual(yield* server.token(), "bearer-2");
    }),
  );
});
