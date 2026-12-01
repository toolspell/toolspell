// Adapted from T3 Code (MIT): apps/server/src/auth/EnvironmentAuth.ts.
import {
  AuthAccessTokenType,
  AuthScope,
  PairingLinksDisabledError,
  type AuthAccessTokenResult,
  type AuthSession,
  type AuthSessionId,
  type AuthWebSocketTicketResult,
  type AuthWebSocketTicketUse,
  type PairingGrant,
  type SessionStatus,
} from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ServerConfig } from "../config.ts";
import * as EnvironmentAuthPolicy from "./EnvironmentAuthPolicy.ts";
import { isAllowedOrigin } from "./origin.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as SessionStore from "./SessionStore.ts";

/** Who a grant, and the session it opens, is for. Renewal and listings key off it. */
export const AUTH_SUBJECTS = {
  /** A link from Settings or `toolspell pair`. */
  pairingLink: "one-time-token",
  /** The admin link the server prints at startup. */
  startup: "administrative-bootstrap",
  /** The desktop app's launch credential. */
  desktop: PairingGrantStore.DESKTOP_BOOTSTRAP_SUBJECT,
  /** A short-lived session the CLI opens to change a running server. */
  cli: "cli",
} as const;

/**
 * Only a plain pairing-link session bound to a DPoP key renews itself, so it can carry a short
 * token and stay signed in while used. Desktop and CLI sessions never renew, so revoking or
 * rotating their credential still cuts them off; without a proof key no session renews.
 */
export const isSelfRenewing = (
  grant: Pick<PairingGrantStore.PairingGrantInput, "method" | "subject">,
  proofKeyThumbprint: string | undefined,
) =>
  proofKeyThumbprint !== undefined &&
  grant.method === "one-time-token" &&
  grant.subject === AUTH_SUBJECTS.pairingLink;

export class MissingSessionCredentialError extends Schema.TaggedError<MissingSessionCredentialError>()(
  "MissingSessionCredentialError",
  {},
) {
  override get message() {
    return "The request carries no session.";
  }
}

export class TokenScopeError extends Schema.TaggedError<TokenScopeError>()("TokenScopeError", {
  reason: Schema.Literals(["unknown", "not-granted"]),
}) {
  override get message() {
    return this.reason === "unknown"
      ? "The requested scope names no permission this server knows."
      : "The credential grants none of the requested scopes.";
  }
}

export type AuthenticatedSession = SessionStore.StoredSession;

export class EnvironmentAuth extends Context.Service<
  EnvironmentAuth,
  {
    /** Whether the request's session is live, with the server's auth descriptor either way. */
    readonly getSessionStatus: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<SessionStatus, SqlError.SqlError>;
    /**
     * Spends a pairing token and opens a browser session with its grant's scopes, replacing the
     * browser's earlier session. The desktop app's credential never pairs: it would put a reusable
     * admin credential in a page URL, so the app trades it at the token exchange instead.
     */
    readonly pair: (
      token: string,
      label: string,
      previousSessionToken: string | undefined,
    ) => Effect.Effect<
      SessionStore.IssuedSession,
      PairingGrantStore.PairingFailedError | PairingLinksDisabledError | SqlError.SqlError
    >;
    /**
     * Trades a bootstrap credential for a session token the client sends as a bearer header. A
     * desktop sign-in ends the desktop app's earlier one, so launches do not pile up sessions.
     */
    readonly exchangeToken: (input: {
      readonly token: string;
      readonly label: string;
      /** Space-separated scopes to keep of the grant's. */
      readonly scope: string | undefined;
    }) => Effect.Effect<
      AuthAccessTokenResult,
      | PairingGrantStore.PairingFailedError
      | PairingLinksDisabledError
      | TokenScopeError
      | SqlError.SqlError
    >;
    /** The session cookie, from a page this server trusts, or else a bearer token. */
    readonly authenticateRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<
      AuthenticatedSession,
      MissingSessionCredentialError | SessionStore.SessionCredentialInvalidError | SqlError.SqlError
    >;
    readonly issueWebSocketTicket: (
      session: Pick<AuthenticatedSession, "id">,
      use: AuthWebSocketTicketUse,
    ) => Effect.Effect<AuthWebSocketTicketResult>;
    readonly authenticateWebSocketTicket: (
      ticket: string,
      use: AuthWebSocketTicketUse,
    ) => Effect.Effect<
      AuthenticatedSession,
      SessionStore.SessionCredentialInvalidError | SqlError.SqlError
    >;
    readonly watchInvalidations: Effect.Effect<
      (session: AuthenticatedSession) => Effect.Effect<void>,
      never,
      Scope.Scope
    >;
    /** A pairing link, unless the auth policy takes none. */
    readonly createPairingGrant: (input: {
      readonly scopes: ReadonlyArray<AuthScope>;
      readonly subject: string;
    }) => Effect.Effect<PairingGrant, PairingLinksDisabledError | SqlError.SqlError>;
    /** Live pairing links, the startup link included. */
    readonly listPairingGrants: Effect.Effect<
      ReadonlyArray<PairingGrantStore.PairingGrantRecord>,
      SqlError.SqlError
    >;
    readonly revokePairingGrant: (id: string) => Effect.Effect<boolean, SqlError.SqlError>;
    /** A session for a client that holds the token itself, such as the CLI. */
    readonly issueSession: (input: {
      readonly subject: string;
      readonly scopes: ReadonlyArray<AuthScope>;
      readonly label: string;
      readonly ttl: Duration.Duration;
    }) => Effect.Effect<SessionStore.IssuedSession, SqlError.SqlError>;
    readonly listSessions: Effect.Effect<
      ReadonlyArray<SessionStore.StoredSession>,
      SqlError.SqlError
    >;
    /** Live sessions as the access screen shows them, marking the caller's own. */
    readonly listClientSessions: (
      currentId: AuthSessionId,
    ) => Effect.Effect<ReadonlyArray<AuthSession>, SqlError.SqlError>;
    readonly revokeSession: (id: AuthSessionId) => Effect.Effect<boolean, SqlError.SqlError>;
  }
>()("toolspell/auth/EnvironmentAuth") {}

const isAuthScope = Schema.is(AuthScope);

/** The known scopes an OAuth `scope` parameter names; a newer or retired name is dropped. */
const parseScope = (scope: string): ReadonlyArray<AuthScope> =>
  scope.split(" ").filter(isAuthScope);

const parseBearerToken = (authorization: string | undefined) => {
  if (authorization === undefined || !/^Bearer /i.test(authorization)) return undefined;
  const token = authorization.slice("Bearer ".length).trim();
  return token.length > 0 ? token : undefined;
};

const logRejected = (error: unknown) =>
  SessionStore.isSessionCredentialInvalidError(error)
    ? Effect.logWarning("Rejected a session credential.").pipe(
        Effect.annotateLogs({ reason: error.reason }),
      )
    : Effect.void;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const policy = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
  const grants = yield* PairingGrantStore.PairingGrantStore;
  const sessions = yield* SessionStore.SessionStore;
  const pairingLinks = EnvironmentAuthPolicy.acceptsPairingLinks(yield* policy.getDescriptor);

  /**
   * Spends a grant the policy takes. Run it in the caller's transaction: a refused link, such as
   * one left from a run under another policy, stays unspent. Untraced: a step of its callers.
   */
  const consumeGrant = Effect.fnUntraced(function* (
    token: string,
    options?: { readonly acceptDesktopCredential?: boolean },
  ) {
    const grant = yield* grants.consume(token, options);
    if (grant.method === "one-time-token" && !pairingLinks) {
      return yield* new PairingLinksDisabledError();
    }
    return grant;
  });

  /** The session of a browser cookie, accepted only from a page this server trusts. */
  const verifyCookie = (request: HttpServerRequest.HttpServerRequest, cookie: string) =>
    // Cookies span ports, so a page on another one would ride the session otherwise.
    isAllowedOrigin({ origin: request.headers.origin, host: request.headers.host }, config)
      ? sessions.verify(cookie)
      : Effect.fail(new SessionStore.SessionCredentialInvalidError({ reason: "origin" }));

  const authenticateRequest = Effect.fn("EnvironmentAuth.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const cookie = request.cookies[config.sessionCookieName];
    const bearer = parseBearerToken(request.headers.authorization);
    if (!cookie) {
      if (bearer === undefined) return yield* new MissingSessionCredentialError();
      return yield* sessions.verify(bearer);
    }
    // A client that sends a bearer token may also carry a stale cookie it cannot clear.
    return yield* verifyCookie(request, cookie).pipe(
      Effect.catchTags({
        SessionCredentialInvalidError: (error) =>
          bearer === undefined ? Effect.fail(error) : sessions.verify(bearer),
      }),
    );
  }, Effect.tapError(logRejected));

  const getSessionStatus = Effect.fn("EnvironmentAuth.getSessionStatus")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const auth = yield* policy.getDescriptor;
    const unauthenticated: SessionStatus = { authenticated: false, scopes: [], auth };
    return yield* authenticateRequest(request).pipe(
      Effect.map((session): SessionStatus => ({
        authenticated: true,
        scopes: session.scopes,
        auth,
        sessionMethod: session.method,
        expiresAt: session.expiresAt,
      })),
      Effect.catchTags({
        MissingSessionCredentialError: () => Effect.succeed(unauthenticated),
        SessionCredentialInvalidError: () => Effect.succeed(unauthenticated),
      }),
    );
  });

  const pair = Effect.fn("EnvironmentAuth.pair")(function* (
    token: string,
    label: string,
    previousSessionToken: string | undefined,
  ) {
    // One transaction, so a grant is spent, and an earlier session ends, only when its successor
    // exists.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const previous =
          previousSessionToken === undefined
            ? undefined
            : yield* sessions
                .verify(previousSessionToken)
                .pipe(Effect.catchTags({ SessionCredentialInvalidError: () => Effect.undefined }));
        const grant = yield* consumeGrant(token);
        return yield* sessions.issue({
          subject: grant.subject,
          method: "browser-session-cookie",
          scopes: grant.scopes,
          label,
          ...(previous?.method === "browser-session-cookie"
            ? { replaceSessionId: previous.id }
            : {}),
        });
      }),
    );
  });

  const exchangeToken = Effect.fn("EnvironmentAuth.exchangeToken")(function* (input: {
    readonly token: string;
    readonly label: string;
    readonly scope: string | undefined;
  }) {
    const requested = input.scope === undefined ? undefined : parseScope(input.scope);
    if (requested?.length === 0) return yield* new TokenScopeError({ reason: "unknown" });
    // One transaction, so a refused scope leaves the grant unspent.
    const { session, token } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const grant = yield* consumeGrant(input.token, { acceptDesktopCredential: true });
        const scopes = grant.scopes.filter((scope) => requested?.includes(scope) ?? true);
        if (scopes.length === 0) return yield* new TokenScopeError({ reason: "not-granted" });
        return yield* sessions.issue({
          subject: grant.subject,
          method: "bearer-access-token",
          scopes,
          label: input.label,
          replaceActiveForSubjectAndMethod: grant.method === "desktop-bootstrap",
        });
      }),
    );
    const now = yield* Clock.currentTimeMillis;
    return {
      access_token: Redacted.value(token),
      issued_token_type: AuthAccessTokenType,
      token_type: "Bearer",
      expires_in: Math.max(0, Math.floor((session.expiresAt - now) / 1000)),
      scope: session.scopes.join(" "),
    } satisfies AuthAccessTokenResult;
  });

  const issueWebSocketTicket = Effect.fn("EnvironmentAuth.issueWebSocketTicket")(function* (
    session: Pick<AuthenticatedSession, "id">,
    use: AuthWebSocketTicketUse,
  ) {
    return yield* sessions.issueWebSocketTicket(session.id, { audience: use });
  });

  const authenticateWebSocketTicket = Effect.fn("EnvironmentAuth.authenticateWebSocketTicket")(
    function* (ticket: string, use: AuthWebSocketTicketUse) {
      return yield* sessions.verifyWebSocketTicket(ticket, use);
    },
    Effect.tapError(logRejected),
  );

  const createPairingGrant = Effect.fn("EnvironmentAuth.createPairingGrant")(function* (input: {
    readonly scopes: ReadonlyArray<AuthScope>;
    readonly subject: string;
  }) {
    if (!pairingLinks) return yield* new PairingLinksDisabledError();
    const { grant, token } = yield* grants.issue({ method: "one-time-token", ...input });
    return { token, scopes: grant.scopes, expiresAt: grant.expiresAt } satisfies PairingGrant;
  });

  const issueSession = Effect.fn("EnvironmentAuth.issueSession")(function* (input: {
    readonly subject: string;
    readonly scopes: ReadonlyArray<AuthScope>;
    readonly label: string;
    readonly ttl: Duration.Duration;
  }) {
    return yield* sessions.issue({ method: "bearer-access-token", ...input });
  });

  const listClientSessions = Effect.fn("EnvironmentAuth.listClientSessions")(function* (
    currentId: AuthSessionId,
  ) {
    return (yield* sessions.listActive).map((session): AuthSession => ({
      id: session.id,
      label: session.label,
      scopes: session.scopes,
      createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      current: session.id === currentId,
    }));
  });

  return EnvironmentAuth.of({
    getSessionStatus,
    pair,
    exchangeToken,
    authenticateRequest,
    issueWebSocketTicket,
    authenticateWebSocketTicket,
    watchInvalidations: sessions.watchInvalidations,
    createPairingGrant,
    listPairingGrants: grants.listActive,
    revokePairingGrant: grants.revoke,
    issueSession,
    listSessions: sessions.listActive,
    listClientSessions,
    revokeSession: sessions.revoke,
  });
});

/** Auth and its stores. Requires storage, the secret store, and crypto. */
export const layer = Layer.effect(EnvironmentAuth, make).pipe(
  Layer.provideMerge(Layer.mergeAll(PairingGrantStore.layer, SessionStore.layer)),
  Layer.provideMerge(EnvironmentAuthPolicy.layer),
);
