import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  authorizeHttpClient,
  BearerCredential,
  makeBearerTokenProvider,
  type BearerTokenProvider,
} from "./credential.ts";

/** A server that accepts only `accepted`, and a provider that hands out `tokens` in turn. */
const setup = (tokens: ReadonlyArray<string>, accepted: string) => {
  const sent: Array<string | undefined> = [];
  let issued = 0;
  const server = HttpClient.make((request) =>
    Effect.sync(() => {
      sent.push(request.headers.authorization);
      const status = request.headers.authorization === `Bearer ${accepted}` ? 200 : 401;
      return HttpClientResponse.fromWeb(request, new Response(null, { status }));
    }),
  );
  const provider: BearerTokenProvider = {
    current: Effect.sync(() => Redacted.make(tokens[issued]!)),
    renew: () => Effect.sync(() => Redacted.make(tokens[++issued]!)),
  };
  const client = authorizeHttpClient(new BearerCredential({ provider }))!(server);
  return { client, sent };
};

describe("bearer requests", () => {
  it.effect("ask the provider once for a fresh token after a 401, then repeat the request", () =>
    Effect.gen(function* () {
      const { client, sent } = setup(["revoked", "fresh"], "fresh");
      const response = yield* client.get("http://toolspell.test/api/auth/websocket-ticket/rpc");
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(sent, ["Bearer revoked", "Bearer fresh"]);
    }),
  );

  it.effect("take a second refusal as the server's answer", () =>
    Effect.gen(function* () {
      const { client, sent } = setup(["revoked", "also-revoked", "unused"], "fresh");
      const response = yield* client.get("http://toolspell.test/api/auth/websocket-ticket/rpc");
      assert.strictEqual(response.status, 401);
      assert.strictEqual(sent.length, 2);
    }),
  );

  it.effect("refused at once, renew the token they sent, so the source exchanges once", () =>
    Effect.gen(function* () {
      // A source like the desktop app's: it replaces only the token named as refused.
      let current = "revoked";
      let exchanges = 0;
      const provider = makeBearerTokenProvider(async (refused) => {
        if (refused === current) {
          exchanges += 1;
          current = `fresh-${exchanges}`;
        }
        return current;
      });
      // The server answers each request with the revoked token when the test says so.
      const held = yield* Queue.unbounded<Deferred.Deferred<void>>();
      const server = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.headers.authorization === "Bearer revoked") {
            const answer = yield* Deferred.make<void>();
            yield* Queue.offer(held, answer);
            yield* Deferred.await(answer);
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }));
          }
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
        }),
      );
      const client = authorizeHttpClient(new BearerCredential({ provider }))!(server);
      const get = client.get("http://toolspell.test/api/auth/websocket-ticket/rpc");
      const first = yield* Effect.forkChild(get);
      const second = yield* Effect.forkChild(get);
      const firstRefusal = yield* Queue.take(held);
      const lateRefusal = yield* Queue.take(held);
      yield* Deferred.succeed(firstRefusal, undefined);
      assert.strictEqual((yield* Fiber.join(first)).status, 200);
      // This refusal names the token already replaced, not the fresh one.
      yield* Deferred.succeed(lateRefusal, undefined);
      assert.strictEqual((yield* Fiber.join(second)).status, 200);
      assert.strictEqual(exchanges, 1);
    }),
  );
});
