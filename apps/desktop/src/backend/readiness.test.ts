import { assert, describe, it } from "@effect/vitest";
import * as DevWebProof from "@toolspell/shared/devWebProof";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as UrlParams from "effect/http/UrlParams";
import * as TestClock from "effect/testing/TestClock";

import { checkReadySignal, proveDevWeb, READY_TIMEOUT } from "./readiness.ts";

describe("checkReadySignal", () => {
  const expected = "http://127.0.0.1:3884";
  it.each([
    { line: '{"origin":"http://127.0.0.1:3884"}', problem: undefined },
    {
      line: '{"origin":"http://127.0.0.1:3885"}',
      problem: "It reported http://127.0.0.1:3885 instead of http://127.0.0.1:3884.",
    },
    {
      line: '{"origin":"http://localhost:3884"}',
      problem: "It reported http://localhost:3884 instead of http://127.0.0.1:3884.",
    },
    { line: '{"origin":3884}', problem: "Its ready signal was malformed." },
    { line: "ready", problem: "Its ready signal was malformed." },
  ])("accepts $line: $problem", ({ line, problem }) => {
    const signal = checkReadySignal(line, expected);
    assert.strictEqual(signal.ok ? undefined : signal.error.message, problem);
  });
});

describe("proveDevWeb", () => {
  const origin = "http://127.0.0.1:5733";
  const secret = Option.some(Redacted.make("shared"));
  const layerCrypto = Layer.mergeAll(
    SecureRandom.layerWebCrypto,
    Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
  );
  /** A Vite that answers with `answer(challenge)`, or never listens when it is undefined. */
  const layerVite = (answer?: (challenge: string) => Effect.Effect<string, never, Mac.Mac>) =>
    Layer.effect(
      HttpClient.HttpClient,
      Effect.gen(function* () {
        const context = yield* Effect.context<Mac.Mac>();
        return HttpClient.make((request) => {
          if (answer === undefined) {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request }),
              }),
            );
          }
          const challenge = Option.getOrElse(
            UrlParams.getFirst(request.urlParams, DevWebProof.DEV_WEB_CHALLENGE_PARAM),
            () => "",
          );
          return answer(challenge).pipe(
            Effect.map((text) => HttpClientResponse.fromWeb(request, new Response(text))),
            Effect.provideContext(context),
          );
        });
      }),
    ).pipe(Layer.provideMerge(layerCrypto));

  it.effect("accepts the answer only the shared secret derives", () =>
    proveDevWeb(origin, secret).pipe(
      Effect.provide(layerVite((challenge) => DevWebProof.derive("shared", challenge))),
    ),
  );

  it.effect.each([
    {
      name: "a Vite with another secret",
      secret,
      vite: layerVite((challenge) => DevWebProof.derive("other", challenge)),
      expected: `${origin} is not this checkout's Vite.`,
    },
    {
      name: "a launch without the secret",
      secret: Option.none(),
      vite: layerVite(),
      expected: "TOOLSPELL_DEV_WEB_SECRET is missing; start the app with vp run dev:desktop.",
    },
  ])("rejects $name", ({ secret, vite, expected }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(proveDevWeb(origin, secret));
      assert.strictEqual(error.message, expected);
    }).pipe(Effect.provide(vite)),
  );

  it.effect("gives up when nothing answers within the wait", () =>
    Effect.gen(function* () {
      const proof = yield* Effect.forkChild(Effect.flip(proveDevWeb(origin, secret)));
      yield* TestClock.adjust(READY_TIMEOUT);
      const error = yield* Fiber.join(proof);
      assert.strictEqual(error.message, `${origin} did not answer.`);
    }).pipe(Effect.provide(layerVite())),
  );
});
