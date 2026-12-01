// Adapted from T3 Code (MIT): packages/contracts/src/environmentHttp.ts.
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";

import {
  AuthAccessTokenResult,
  type AuthScope,
  type AuthSessionId,
  AuthTokenExchangeRequest,
  AuthWebSocketTicketParams,
  AuthWebSocketTicketResult,
  PairRequest,
  ResponseAuthDescriptor,
  type ServerAuthSessionMethod,
  SessionStatus,
} from "./auth.ts";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const AUTH_SESSION_PATH = "/api/auth/session";

/**
 * Where a client's OTLP/HTTP JSON trace exporter posts its spans, with its session's credential
 * and the `operate` scope. Outside the typed API: OTLP exporters post their own body.
 */
export const CLIENT_TRACES_PATH = "/api/observability/v1/traces";

/** Clients compare `protocolVersion` with their own `PROTOCOL_VERSION` before opening a socket. */
const ServerHealth = Schema.Struct({
  ok: Schema.Boolean,
  version: Schema.String,
  protocolVersion: Schema.Int,
});

/** Which pending migration runs now, while the server upgrades its database at startup. */
export const DatabaseMigrationProgress = Schema.Struct({
  current: Schema.Int.check(Schema.isGreaterThan(0)),
  total: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type DatabaseMigrationProgress = typeof DatabaseMigrationProgress.Type;

/** The body of the 503 a server answers with before it serves requests. */
export const ServerStartupStatus = Schema.Struct({
  status: Schema.Literal("starting"),
  migration: Schema.NullOr(DatabaseMigrationProgress),
});
export type ServerStartupStatus = typeof ServerStartupStatus.Type;

/** What a client learns about an environment before it pairs, such as the id it keys it by. */
export const EnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  /** The host's name. Only for a session, or a server other devices can reach. */
  label: Schema.optionalKey(TrimmedNonEmptyString),
  serverVersion: TrimmedNonEmptyString,
  auth: Schema.optionalKey(ResponseAuthDescriptor),
});
export type EnvironmentDescriptor = typeof EnvironmentDescriptor.Type;

/** A client that is not a browser sends its session token here instead of the cookie. */
const OptionalBearerHeaders = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
  /** A DPoP proof, for a session bound to the client's proof key. */
  dpop: Schema.optionalKey(Schema.String),
});

const OptionalDpopProofHeaders = Schema.Struct({
  dpop: Schema.optionalKey(Schema.String),
});

// Failure bodies keep `message`: clients show it, and older clients read only that field.

export class EnvironmentHttpBadRequestError extends Schema.TaggedError<EnvironmentHttpBadRequestError>()(
  "EnvironmentHttpBadRequestError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class EnvironmentHttpUnauthorizedError extends Schema.TaggedError<EnvironmentHttpUnauthorizedError>()(
  "EnvironmentHttpUnauthorizedError",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

export class EnvironmentHttpForbiddenError extends Schema.TaggedError<EnvironmentHttpForbiddenError>()(
  "EnvironmentHttpForbiddenError",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/**
 * Refuses a browser request from a page this server (or its dev proxy) did not serve, before the
 * body is read. Cookies do not isolate ports, so another local page could otherwise ride them.
 */
export class EnvironmentSameOrigin extends HttpApiMiddleware.Service<EnvironmentSameOrigin>()(
  "toolspell/contracts/EnvironmentSameOrigin",
  { error: EnvironmentHttpForbiddenError },
) {}

/** The session an authenticated request carries, by cookie or bearer token. */
export class EnvironmentAuthenticatedPrincipal extends Context.Service<
  EnvironmentAuthenticatedPrincipal,
  {
    readonly sessionId: AuthSessionId;
    readonly subject: string;
    readonly method: ServerAuthSessionMethod;
    readonly scopes: ReadonlyArray<AuthScope>;
    readonly expiresAt: number;
  }
>()("@toolspell/contracts/environmentHttp/EnvironmentAuthenticatedPrincipal") {}

/** Admits a request only with a live session, and hands its handler that session. */
export class EnvironmentAuthenticatedAuth extends HttpApiMiddleware.Service<
  EnvironmentAuthenticatedAuth,
  { provides: EnvironmentAuthenticatedPrincipal }
>()("toolspell/contracts/EnvironmentAuthenticatedAuth", {
  error: EnvironmentHttpUnauthorizedError,
}) {}

class EnvironmentMetadataHttpApi extends HttpApiGroup.make("metadata")
  .add(HttpApiEndpoint.get("health", "/health", { success: ServerHealth }))
  .add(
    HttpApiEndpoint.get("descriptor", "/.well-known/toolspell/environment", {
      success: EnvironmentDescriptor,
    }),
  ) {}

// A browser's session travels as an HttpOnly cookie, so its JavaScript never holds the credential.
// Other clients exchange a bootstrap credential at `/oauth/token` and send the session as a bearer
// token; a socket upgrade cannot carry headers from a browser, so they open it with a ticket.
class EnvironmentAuthHttpApi extends HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("pair", "/api/auth/pair", {
      payload: PairRequest,
      success: SessionStatus,
      error: [EnvironmentHttpUnauthorizedError, EnvironmentHttpForbiddenError],
    }).middleware(EnvironmentSameOrigin),
  )
  .add(
    HttpApiEndpoint.get("session", AUTH_SESSION_PATH, {
      headers: OptionalBearerHeaders,
      success: SessionStatus,
    }),
  )
  .add(
    HttpApiEndpoint.post("token", "/oauth/token", {
      headers: OptionalDpopProofHeaders,
      payload: AuthTokenExchangeRequest,
      success: AuthAccessTokenResult,
      error: [
        EnvironmentHttpBadRequestError,
        EnvironmentHttpUnauthorizedError,
        EnvironmentHttpForbiddenError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("webSocketTicket", "/api/auth/websocket-ticket", {
      headers: OptionalBearerHeaders,
      success: AuthWebSocketTicketResult,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("webSocketTicketFor", "/api/auth/websocket-ticket/:use", {
      headers: OptionalBearerHeaders,
      params: AuthWebSocketTicketParams,
      success: AuthWebSocketTicketResult,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

/** Every HTTP route clients call. The web client's static files stay plain router routes. */
export class EnvironmentHttpApi extends HttpApi.make("environment")
  .add(EnvironmentMetadataHttpApi)
  .add(EnvironmentAuthHttpApi) {}
