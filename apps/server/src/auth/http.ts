// Adapted from T3 Code (MIT): apps/server/src/auth/http.ts.
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentSameOrigin,
  type SessionStatus,
} from "@toolspell/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Cookies from "effect/http/Cookies";
import * as HttpEffect from "effect/http/HttpEffect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { ServerConfig } from "../config.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { isAllowedOrigin } from "./origin.ts";

/** Whether a browser request comes from a page this server (or its dev proxy) served. */
export const isSameOriginRequest = Effect.fn("http.isSameOriginRequest")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const config = yield* ServerConfig;
  return isAllowedOrigin({ origin: request.headers.origin, host: request.headers.host }, config);
});

export const layerSameOrigin = Layer.effect(
  EnvironmentSameOrigin,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          !isAllowedOrigin({ origin: request.headers.origin, host: request.headers.host }, config)
        ) {
          return yield* new EnvironmentHttpForbiddenError({
            message: "Requests from other origins are not allowed.",
          });
        }
        return yield* httpEffect;
      });
  }),
);

export const layerAuthenticated = Layer.effect(
  EnvironmentAuthenticatedAuth,
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth.authenticateRequest(request).pipe(
          Effect.catchTags({
            MissingSessionCredentialError: () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({ message: "Pair this device first." }),
              ),
            SessionCredentialInvalidError: () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({ message: "Pair this device first." }),
              ),
            SqlError: Effect.die,
          }),
        );
        return yield* httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: session.id,
            subject: session.subject,
            method: session.method,
            scopes: session.scopes,
            expiresAt: session.expiresAt,
          }),
        );
      });
  }),
);

/** A response that carries or depends on a credential must not be stored by a browser or proxy cache. */
const appendCredentialResponseHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * Sets the session cookie, which ends with the session, on the response the endpoint's result
 * becomes. Untraced: the pair endpoint's span covers it.
 */
const appendSessionCookie = Effect.fnUntraced(function* (
  token: Redacted.Redacted<string>,
  expiresAt: number,
) {
  const config = yield* ServerConfig;
  const cookies = Cookies.set(Cookies.empty, config.sessionCookieName, Redacted.value(token), {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    expires: DateTime.toDate(DateTime.makeUnsafe(expiresAt)),
    secure: config.secureCookies,
  });
  if (Result.isFailure(cookies)) return yield* Effect.die(cookies.failure);
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.mergeCookies(response, cookies.success)),
  );
});

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "auth",
  // Untraced: builds the handlers once, at startup; each handler has its own span.
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const config = yield* ServerConfig;
    return handlers
      .handle(
        "pair",
        Effect.fn("environment.auth.pair")(
          function* ({ payload, request }) {
            const label = payload.label ?? request.headers["user-agent"] ?? "Unknown device";
            const { session, token } = yield* auth.pair(
              payload.token,
              label.slice(0, 200),
              request.cookies[config.sessionCookieName],
            );
            yield* appendSessionCookie(token, session.expiresAt);
            yield* appendCredentialResponseHeaders;
            return {
              authenticated: true,
              scopes: session.scopes,
              sessionMethod: session.method,
              expiresAt: session.expiresAt,
            } satisfies SessionStatus;
          },
          Effect.catchTags({
            PairingFailedError: (error) =>
              Effect.fail(new EnvironmentHttpUnauthorizedError({ message: error.message })),
            PairingLinksDisabledError: (error) =>
              Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            SqlError: Effect.die,
          }),
        ),
      )
      .handle(
        "session",
        Effect.fn("environment.auth.session")(
          function* ({ request }) {
            yield* appendCredentialResponseHeaders;
            return yield* auth.getSessionStatus(request);
          },
          Effect.catchTags({ SqlError: Effect.die }),
        ),
      )
      .handle(
        "token",
        Effect.fn("environment.auth.token")(
          function* ({ payload, request }) {
            yield* appendCredentialResponseHeaders;
            const label = payload.client_label ?? request.headers["user-agent"] ?? "Unknown device";
            return yield* auth.exchangeToken({
              token: payload.subject_token,
              label: label.slice(0, 200),
              scope: payload.scope,
            });
          },
          Effect.catchTags({
            PairingFailedError: (error) =>
              Effect.fail(new EnvironmentHttpUnauthorizedError({ message: error.message })),
            PairingLinksDisabledError: (error) =>
              Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            TokenScopeError: (error) =>
              Effect.fail(new EnvironmentHttpBadRequestError({ message: error.message })),
            SqlError: Effect.die,
          }),
        ),
      )
      .handle(
        "webSocketTicket",
        Effect.fn("environment.auth.webSocketTicket")(function* () {
          const session = yield* EnvironmentAuthenticatedPrincipal;
          yield* appendCredentialResponseHeaders;
          return yield* auth.issueWebSocketTicket({ id: session.sessionId }, "rpc");
        }),
      )
      .handle(
        "webSocketTicketFor",
        Effect.fn("environment.auth.webSocketTicketFor")(function* ({ params }) {
          const session = yield* EnvironmentAuthenticatedPrincipal;
          yield* appendCredentialResponseHeaders;
          return yield* auth.issueWebSocketTicket({ id: session.sessionId }, params.use);
        }),
      );
  }),
);
