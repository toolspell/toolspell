// Auth descriptor, token exchange and tickets adapted from T3 Code (MIT): packages/contracts/src/auth.ts.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

import { EpochMillis, ForwardCompatibleArray, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * - `read`: see state and subscribe to it.
 * - `operate`: dispatch commands that change state.
 * - `admin`: manage access to the server (pair devices, revoke sessions).
 */
export const AuthScope = Schema.Literals(["read", "operate", "admin"]);
export type AuthScope = typeof AuthScope.Type;

export const ALL_AUTH_SCOPES: ReadonlyArray<AuthScope> = AuthScope.literals;
export const STANDARD_AUTH_SCOPES: ReadonlyArray<AuthScope> = ["read", "operate"];

/**
 * Scopes in a response. A scope a newer server added is dropped instead of failing the response,
 * so it cannot lock older clients out. Grant requests and stored authority stay strict.
 */
export const ResponseScopes = ForwardCompatibleArray(AuthScope);

export const AuthSessionId = TrimmedNonEmptyString.pipe(Schema.brand("AuthSessionId"));
export type AuthSessionId = typeof AuthSessionId.Type;

export const AuthSession = Schema.Struct({
  id: AuthSessionId,
  label: Schema.String,
  scopes: ResponseScopes,
  createdAt: EpochMillis,
  lastSeenAt: EpochMillis,
  /** True for the session making the request. */
  current: Schema.Boolean,
});
export type AuthSession = typeof AuthSession.Type;

export const PairingGrant = Schema.Struct({
  token: TrimmedNonEmptyString,
  scopes: ResponseScopes,
  expiresAt: EpochMillis,
});
export type PairingGrant = typeof PairingGrant.Type;

export class AuthorizationError extends Schema.TaggedError<AuthorizationError>()(
  "AuthorizationError",
  {
    message: Schema.String,
    requiredScope: AuthScope,
  },
) {}

/** The server's auth policy takes no pairing links: it is the desktop app's own server. */
export class PairingLinksDisabledError extends Schema.TaggedError<PairingLinksDisabledError>()(
  "PairingLinksDisabledError",
  {},
) {
  override get message() {
    return "This server signs in only the desktop app that started it, so it takes no pairing links.";
  }
}

/** Checks each RPC call against the scopes of the session that opened the socket. */
export class RpcAuthorization extends RpcMiddleware.Service<RpcAuthorization>()(
  "toolspell/contracts/RpcAuthorization",
  { error: AuthorizationError },
) {}

export const PairRequest = Schema.Struct({
  token: TrimmedNonEmptyString,
  label: Schema.optionalKey(Schema.String),
});
export type PairRequest = typeof PairRequest.Type;

/**
 * How a server admits clients, from its mode and the interface it binds: the desktop app's own
 * server on loopback, a server only this machine reaches, or one other devices can reach.
 */
export const ServerAuthPolicy = Schema.Literals([
  "desktop-managed-local",
  "loopback-browser",
  "remote-reachable",
]);
export type ServerAuthPolicy = typeof ServerAuthPolicy.Type;

/** What a client trades for a session: the desktop app's launch token, or a pairing link. */
export const ServerAuthBootstrapMethod = Schema.Literals(["desktop-bootstrap", "one-time-token"]);
export type ServerAuthBootstrapMethod = typeof ServerAuthBootstrapMethod.Type;

/** How a client presents its session: a browser's HttpOnly cookie, or a token in a header. */
export const ServerAuthSessionMethod = Schema.Literals([
  "browser-session-cookie",
  "bearer-access-token",
  "dpop-access-token",
]);
export type ServerAuthSessionMethod = typeof ServerAuthSessionMethod.Type;

/** Tells a client, before it holds a session, whether to pair or to use the desktop bootstrap. */
export const ServerAuthDescriptor = Schema.Struct({
  policy: ServerAuthPolicy,
  bootstrapMethods: ForwardCompatibleArray(ServerAuthBootstrapMethod),
  sessionMethods: ForwardCompatibleArray(ServerAuthSessionMethod),
});
export type ServerAuthDescriptor = typeof ServerAuthDescriptor.Type;

/** A descriptor an older client cannot read, such as one with a newer policy, reads as absent. */
export const ResponseAuthDescriptor = ServerAuthDescriptor.pipe(
  Schema.catchDecoding(() => Effect.succeedNone),
);

/** A session method an older client does not know, such as a newer server's, reads as absent. */
const ResponseSessionMethod = ServerAuthSessionMethod.pipe(
  Schema.catchDecoding(() => Effect.succeedNone),
);

export const SessionStatus = Schema.Struct({
  authenticated: Schema.Boolean,
  scopes: ResponseScopes,
  auth: Schema.optionalKey(ResponseAuthDescriptor),
  /** Set while authenticated, like `expiresAt`. */
  sessionMethod: Schema.optionalKey(ResponseSessionMethod),
  expiresAt: Schema.optionalKey(EpochMillis),
});
export type SessionStatus = typeof SessionStatus.Type;

// OAuth 2.0 Token Exchange (RFC 8693) names, so standard clients and libraries read the exchange.
export const AuthTokenExchangeGrantType = "urn:ietf:params:oauth:grant-type:token-exchange";
export const AuthAccessTokenType = "urn:ietf:params:oauth:token-type:access_token";
/** A pairing token, the desktop app's launch token, or a token derived from its secret. */
export const AuthEnvironmentBootstrapTokenType =
  "urn:toolspell:params:oauth:token-type:environment-bootstrap";

/** Trades a bootstrap credential for a session token a client sends as a bearer header. */
export const AuthTokenExchangeRequest = Schema.Struct({
  grant_type: Schema.Literal(AuthTokenExchangeGrantType),
  subject_token: TrimmedNonEmptyString,
  subject_token_type: Schema.Literal(AuthEnvironmentBootstrapTokenType),
  requested_token_type: Schema.Literal(AuthAccessTokenType),
  /** Space-separated scopes to keep of the grant's; absent keeps them all. */
  scope: Schema.optionalKey(TrimmedNonEmptyString),
  client_label: Schema.optionalKey(TrimmedNonEmptyString),
}).pipe(HttpApiSchema.asFormUrlEncoded());
export type AuthTokenExchangeRequest = typeof AuthTokenExchangeRequest.Type;

export const AuthAccessTokenResult = Schema.Struct({
  access_token: TrimmedNonEmptyString,
  issued_token_type: Schema.Literal(AuthAccessTokenType),
  /** `Bearer`, or `DPoP` once a client binds its session to a proof key. A string, as in OAuth. */
  token_type: TrimmedNonEmptyString,
  /** Seconds until the session ends. */
  expires_in: Schema.Number,
  /** The granted scopes, space-separated. */
  scope: TrimmedNonEmptyString,
});
export type AuthAccessTokenResult = typeof AuthAccessTokenResult.Type;

/** What a WebSocket ticket opens; the bare ticket route mints one for `rpc`. */
export const AuthWebSocketTicketUse = Schema.Literals(["rpc"]);
export type AuthWebSocketTicketUse = typeof AuthWebSocketTicketUse.Type;

export const AuthWebSocketTicketParams = Schema.Struct({ use: AuthWebSocketTicketUse });

/**
 * A signed credential for a single socket upgrade within five minutes, sent as
 * `WS_TICKET_QUERY_PARAM`, so a client that holds its session token in a header never puts that
 * token in a URL. The server refuses a ticket it has seen before.
 */
export const AuthWebSocketTicketResult = Schema.Struct({
  ticket: Schema.RedactedFromValue(TrimmedNonEmptyString),
  expiresAt: EpochMillis,
});
export type AuthWebSocketTicketResult = typeof AuthWebSocketTicketResult.Type;

export const WS_TICKET_QUERY_PARAM = "ticket";
