import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import { authorizeHttpClient, BearerCredential, type BearerTokenProvider } from "./credential.ts";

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
    renew: Effect.sync(() => Redacted.make(tokens[++issued]!)),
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
});
