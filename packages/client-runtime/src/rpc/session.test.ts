import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  WS_PATH,
} from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import {
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { makeFakeEnvironment, type FakeEnvironmentOptions } from "../testing/fakeEnvironment.ts";
import * as RpcSession from "./session.ts";

const FAKE_ENVIRONMENT_ID = EnvironmentId.make("environment-fake");

/** What an attempt learned over HTTP and the socket then has to confirm, as `prepared` overrides. */
const withSession = <A, E>(
  options: FakeEnvironmentOptions,
  prepared: Partial<PreparedConnection>,
  use: (session: RpcSession.RpcSession) => Effect.Effect<A, E>,
) => {
  const environment = makeFakeEnvironment(options);
  const target = new PrimaryConnectionTarget({
    environmentId: FAKE_ENVIRONMENT_ID,
    label: "Fake server",
    ...environment.target,
  });
  return Effect.gen(function* () {
    const factory = yield* RpcSession.RpcSessionFactory;
    const socketUrl = environmentEndpointUrl(target.wsBaseUrl, WS_PATH);
    return yield* use(
      yield* factory.connect({
        environmentId: FAKE_ENVIRONMENT_ID,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: `${socketUrl}?${PROTOCOL_QUERY_PARAM}=${PROTOCOL_VERSION}`,
        scopes: options.scopes ?? ["read", "operate", "admin"],
        pairable: true,
        serverVersion: "0.0.0-fake",
        target,
        ...prepared,
      }),
    );
  }).pipe(Effect.provide(RpcSession.layer.pipe(Layer.provide(environment.layer))));
};

const failure = <A>(effect: Effect.Effect<A, ConnectionAttemptError>) =>
  effect.pipe(
    Effect.result,
    Effect.map((result) => (Result.isFailure(result) ? result.failure : undefined)),
  );

describe("RpcSession readiness", () => {
  it.effect("is ready when the socket's session is the one the attempt prepared", () =>
    withSession({ scopes: ["read"] }, { scopes: ["read"] }, (session) =>
      Effect.gen(function* () {
        assert.isUndefined(yield* failure(session.ready));
        assert.isUndefined(yield* failure(session.probe));
      }),
    ),
  );

  it.effect(
    "is ready on a server older than its environment id, which the HTTP check vouched for",
    () =>
      withSession({ withoutEnvironmentIdInInfo: true }, {}, (session) =>
        Effect.gen(function* () {
          assert.isUndefined(yield* failure(session.ready));
        }),
      ),
  );

  // Retried with backoff, not blocked: the next attempt's descriptor check says whether this
  // environment changed (then it registers the new one) or the HTTP and socket routes disagree.
  it.effect("is not ready on another environment than the attempt prepared", () =>
    withSession({}, { environmentId: EnvironmentId.make("environment-before") }, (session) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* failure(session.ready))?._tag, "ConnectionTransientError");
        assert.strictEqual((yield* failure(session.probe))?._tag, "ConnectionTransientError");
      }),
    ),
  );

  it.effect.each([
    { name: "fewer", server: ["read"], prepared: ["read", "operate", "admin"] },
    { name: "more", server: ["read", "operate", "admin"], prepared: ["read"] },
    // As many entries as the prepared scopes, but only one distinct scope.
    {
      name: "fewer distinct",
      server: ["read", "read", "read"],
      prepared: ["read", "operate", "admin"],
    },
  ] as const)("is not ready on a session with $name scopes than prepared", ({ server, prepared }) =>
    withSession({ scopes: server }, { scopes: prepared }, (session) =>
      Effect.gen(function* () {
        // The retry prepares again, with the scopes the server sees now.
        assert.strictEqual((yield* failure(session.ready))?._tag, "ConnectionTransientError");
        assert.strictEqual((yield* failure(session.probe))?._tag, "ConnectionTransientError");
      }),
    ),
  );
});
