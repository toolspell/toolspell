// The desktop app's session with its own server: the main process trades the launch's bootstrap
// credential for a bearer token, which the window asks for over IPC. Adapted from T3 Code (MIT):
// apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts.
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
} from "@toolspell/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";

const EXCHANGE_ATTEMPT_TIMEOUT = Duration.seconds(10);
// A server busy right after ready may need several attempts.
const TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const TRANSIENT_STATUS_CODES = new Set([502, 503, 504]);
const CLIENT_LABEL = "Toolspell desktop app";

export class DesktopLocalEnvironmentAuthError extends Schema.TaggedError<DesktopLocalEnvironmentAuthError>()(
  "DesktopLocalEnvironmentAuthError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The desktop app could not sign in to its server.";
  }
}

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    /**
     * The app's bearer token for its own server, once a run is ready, so the window can wait on
     * it for the server. Each exchange ends the app's previous desktop session, so the token is
     * cached, and only `refused`, the cached token the server turned down, exchanges again; an
     * older refused token gets the cached one.
     */
    readonly getBearerToken: (
      refused: Option.Option<string>,
    ) => Effect.Effect<Redacted.Redacted<string>, DesktopLocalEnvironmentAuthError>;
  }
>()("@toolspell/desktop/backend/DesktopLocalEnvironmentAuth") {}

type ExchangeError = Effect.Error<ReturnType<typeof exchangeOnce>>;

const isTransient = (error: ExchangeError | Cause.TimeoutError | Cause.NoSuchElementError) => {
  switch (error._tag) {
    case "TimeoutError":
    // The run ended between ready and the exchange; the next one has a secret of its own.
    case "NoSuchElementError":
      return true;
    case "HttpClientError":
      return error.response === undefined || TRANSIENT_STATUS_CODES.has(error.response.status);
    default:
      return false;
  }
};

const exchangeOnce = Effect.fn("DesktopLocalEnvironmentAuth.exchangeOnce")(function* (
  httpBaseUrl: string,
  bootstrapToken: Redacted.Redacted<string>,
) {
  const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: httpBaseUrl });
  const session = yield* client.auth.token({
    headers: {},
    payload: {
      grant_type: AuthTokenExchangeGrantType,
      subject_token: Redacted.value(bootstrapToken),
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
      client_label: CLIENT_LABEL,
    },
  });
  return Redacted.make(session.access_token);
});

const make = Effect.gen(function* () {
  const state = yield* DesktopState.DesktopState;
  const backend = yield* DesktopBackendManager.DesktopBackendManager;
  const httpClient = yield* HttpClient.HttpClient;
  const cached = yield* Ref.make(Option.none<Redacted.Redacted<string>>());
  const mutex = yield* Semaphore.make(1);

  const awaitReadyBackend = SubscriptionRef.changes(state.readyBackend).pipe(
    Stream.filter(Option.isSome),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.map((ready) => ready.value),
    Effect.orDie,
  );

  // Each attempt waits for a ready run. Its token is derived from that run's secret, so one that
  // reaches whatever took the port after the run exited opens no other run.
  const exchange = Effect.gen(function* () {
    const ready = yield* awaitReadyBackend;
    // Derived now: the token the run started with may be from an earlier time window.
    const bootstrapToken = yield* Effect.flatMap(backend.currentBootstrapToken, Effect.fromOption);
    return yield* exchangeOnce(ready.httpBaseUrl, bootstrapToken).pipe(
      Effect.timeout(EXCHANGE_ATTEMPT_TIMEOUT),
    );
  }).pipe(
    Effect.retry({ while: isTransient, schedule: Schedule.spaced(TRANSIENT_RETRY_INTERVAL) }),
    Effect.timeout(TRANSIENT_RETRY_TIMEOUT),
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.mapError((cause) => new DesktopLocalEnvironmentAuthError({ cause })),
  );

  const getBearerToken = Effect.fn("DesktopLocalEnvironmentAuth.getBearerToken")(function* (
    refused: Option.Option<string>,
  ) {
    yield* awaitReadyBackend;
    const current = yield* Ref.get(cached);
    if (Option.isSome(current)) {
      const isRefused = Option.contains(refused, Redacted.value(current.value));
      if (!isRefused) return current.value;
      yield* Ref.set(cached, Option.none());
    }
    const token = yield* exchange;
    yield* Ref.set(cached, Option.some(token));
    return token;
  }, mutex.withPermits(1));

  return DesktopLocalEnvironmentAuth.of({ getBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
