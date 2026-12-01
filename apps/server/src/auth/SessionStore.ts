// Adapted from T3 Code (MIT): apps/server/src/auth/SessionStore.ts.
import { AuthScope, AuthSessionId, ServerAuthSessionMethod } from "@toolspell/contracts";
import { secretTokenPrefix } from "@toolspell/shared/secretToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import { deleteInBatches, PRUNE_BATCH_SIZE, settledCutoff } from "../persistence/retention.ts";
import * as PayloadSigner from "./PayloadSigner.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

export const DEFAULT_SESSION_TTL = Duration.days(30);
export const DEFAULT_WEBSOCKET_TICKET_TTL = Duration.minutes(5);
/** Tickets in use at once; past it, an upgrade waits for older tickets to expire. */
export const MAX_SPENT_TICKETS = 10_000;
// Timers stand still while the machine sleeps, so the clock is read again at least this often.
const EXPIRY_CHECK_INTERVAL = Duration.minutes(1);
const SIGNING_SECRET_NAME = "server-signing-key";
const SIGNING_SECRET_BYTES = 32;
const TOKEN_PREFIX = secretTokenPrefix("sess");

/**
 * What a session token carries after its prefix, as `<base64url(claims)>.<signature>`. Clients
 * hold tokens for weeks, so a change must still decode the ones already issued
 * (`StoredFormats.test.ts`). Scopes stay out: the session row is their only authority.
 */
export const SessionClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: AuthSessionId,
  sub: Schema.String,
  method: ServerAuthSessionMethod,
  /** The DPoP key the session is bound to. */
  jkt: Schema.optionalKey(Schema.String),
  /** Signed, so only a session issued as renewable can renew. */
  rnw: Schema.optionalKey(Schema.Literal(1)),
  iat: Schema.Number,
  exp: Schema.Number,
});
type SessionClaims = typeof SessionClaims.Type;
const SessionClaimsJson = Schema.fromJsonString(SessionClaims);
const encodeClaims = Schema.encodeEffect(SessionClaimsJson);
const decodeClaims = Schema.decodeUnknownEffect(SessionClaimsJson);

/**
 * What a WebSocket ticket carries, as `<base64url(claims)>.<signature>` with the session key.
 * `kind` keeps a ticket from passing as a session token and the other way round.
 */
const WebSocketClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("websocket"),
  sid: AuthSessionId,
  /** Its id, which the server refuses to see twice. */
  jti: Schema.String,
  /** The server run that issued it. A restart forgets spent ids, so it refuses earlier runs'. */
  run: Schema.String,
  /** The route the ticket opens. */
  aud: Schema.String,
  /** The DPoP key a ticket of a bound session needs a proof from at the upgrade. */
  jkt: Schema.optionalKey(Schema.String),
  iat: Schema.Number,
  exp: Schema.Number,
});
type WebSocketClaims = typeof WebSocketClaims.Type;
const WebSocketClaimsJson = Schema.fromJsonString(WebSocketClaims);
const encodeWebSocketClaims = Schema.encodeEffect(WebSocketClaimsJson);
const decodeWebSocketClaims = Schema.decodeUnknownEffect(WebSocketClaimsJson);

export class SessionCredentialInvalidError extends Schema.TaggedError<SessionCredentialInvalidError>()(
  "SessionCredentialInvalidError",
  {
    reason: Schema.Literals([
      "malformed",
      "signature",
      "claims",
      "expired",
      "inactive",
      "audience",
      "replayed",
      "restarted",
      "busy",
      "origin",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.reason) {
      case "malformed":
        return "The session credential is malformed.";
      case "signature":
        return "The session credential's signature does not match this server's key.";
      case "claims":
        return "The session credential's claims are not valid.";
      case "expired":
        return "The session credential expired.";
      case "inactive":
        return "The session was revoked, expired, or never existed here.";
      case "audience":
        return "The WebSocket ticket was issued for another route.";
      case "replayed":
        return "The WebSocket ticket was already used.";
      case "restarted":
        return "The WebSocket ticket is from before the server restarted.";
      case "busy":
        return "Too many WebSocket tickets are in use; try again in a few minutes.";
      case "origin":
        return "A browser session is accepted only from the app's own origin.";
    }
  }
}

export const isSessionCredentialInvalidError = Schema.is(SessionCredentialInvalidError);

export interface StoredSession {
  readonly id: AuthSessionId;
  /** Who the session is for, such as a pairing link or the desktop app; from its grant. */
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
  readonly label: string;
  readonly scopes: ReadonlyArray<AuthScope>;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly lastSeenAt: number;
}

export interface IssueSessionInput {
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
  readonly scopes: ReadonlyArray<AuthScope>;
  readonly label: string;
  readonly ttl?: Duration.Duration;
  /** Keeps the session alive this long past each renewal; `ttl` then bounds only the token. */
  readonly renewalWindow?: Duration.Duration;
  /** Revokes the live sessions of the same subject and method, closing their sockets. */
  readonly replaceActiveForSubjectAndMethod?: boolean;
  /** Revokes this session if it is live and of the same method, closing its sockets. */
  readonly replaceSessionId?: AuthSessionId;
}

export interface IssuedSession {
  readonly session: StoredSession;
  readonly token: Redacted.Redacted<string>;
}

export interface IssuedWebSocketTicket {
  readonly ticket: Redacted.Redacted<string>;
  readonly expiresAt: number;
}

/** An `auth_sessions` row. */
export const SessionRow = Schema.Struct({
  id: AuthSessionId,
  subject: Schema.String,
  method: ServerAuthSessionMethod,
  label: Schema.String,
  scopes: Schema.fromJsonString(Schema.Array(AuthScope)),
  created_at: Schema.Number,
  expires_at: Schema.Number,
  last_seen_at: Schema.Number,
});
const decodeSessionRow = Schema.decodeUnknownEffect(SessionRow);
const decodeSessionIds = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: AuthSessionId })),
);
const encodeScopes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(AuthScope)));

const toStoredSession = (row: unknown) =>
  decodeSessionRow(row).pipe(
    Effect.orDie,
    Effect.map((session): StoredSession => ({
      id: session.id,
      subject: session.subject,
      method: session.method,
      label: session.label,
      scopes: session.scopes,
      createdAt: session.created_at,
      expiresAt: session.expires_at,
      lastSeenAt: session.last_seen_at,
    })),
  );

/**
 * Sessions as signed tokens backed by a row. The signing key lives in `ServerSecretStore`, so a
 * copied database cannot sign in; the row lets a revocation end a token before it expires.
 */
export class SessionStore extends Context.Service<
  SessionStore,
  {
    readonly issue: (input: IssueSessionInput) => Effect.Effect<IssuedSession, SqlError.SqlError>;
    /** The live session a token belongs to. Marks it as seen. */
    readonly verify: (
      token: string,
    ) => Effect.Effect<StoredSession, SessionCredentialInvalidError | SqlError.SqlError>;
    /** A ticket for one upgrade to `audience` of a session, signed with the session key. */
    readonly issueWebSocketTicket: (
      sessionId: AuthSessionId,
      input: { readonly audience: string; readonly ttl?: Duration.Duration },
    ) => Effect.Effect<IssuedWebSocketTicket>;
    /** The live session a ticket for `audience` belongs to, once. Marks it as seen. */
    readonly verifyWebSocketTicket: (
      ticket: string,
      audience: string,
    ) => Effect.Effect<StoredSession, SessionCredentialInvalidError | SqlError.SqlError>;
    readonly listActive: Effect.Effect<ReadonlyArray<StoredSession>, SqlError.SqlError>;
    /** Whether a live session was revoked. Its open sockets close. */
    readonly revoke: (id: AuthSessionId) => Effect.Effect<boolean, SqlError.SqlError>;
    /**
     * Deletes sessions revoked or expired longer than the retention ago. A token whose row is
     * gone verifies as inactive, like a revoked one.
     */
    readonly pruneEnded: Effect.Effect<number, SqlError.SqlError>;
    /**
     * Subscribes now and returns a wait that ends when the session is revoked or expires.
     * Subscribe before verifying, so a revocation in between is not missed.
     */
    readonly watchInvalidations: Effect.Effect<
      (session: Pick<StoredSession, "id" | "expiresAt">) => Effect.Effect<void>,
      never,
      Scope.Scope
    >;
  }
>()("toolspell/auth/SessionStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const signer = yield* PayloadSigner.fromSecret(
    yield* secrets.getOrCreateRandom(SIGNING_SECRET_NAME, SIGNING_SECRET_BYTES),
  );
  const revocations = yield* PubSub.unbounded<AuthSessionId>();
  // Ticket ids already used, with their expiry, in the order they were spent. In memory: a
  // restart forgets them, and refuses the tickets of earlier runs instead.
  const spentTickets = new Map<string, number>();
  const run = yield* random.uuidV4();

  /** Records a ticket's first use; false when it was used before or too many are in use. */
  const spendTicket = (jti: string, expiresAt: number, now: number) =>
    Effect.sync(() => {
      for (const [spent, spentExpiresAt] of spentTickets) {
        if (spentExpiresAt > now) break;
        spentTickets.delete(spent);
      }
      if (spentTickets.has(jti)) return "replayed" as const;
      // Spend order is not expiry order, so a full record drops every expired id before it refuses.
      if (spentTickets.size >= MAX_SPENT_TICKETS) {
        for (const [spent, spentExpiresAt] of spentTickets) {
          if (spentExpiresAt <= now) spentTickets.delete(spent);
        }
      }
      if (spentTickets.size >= MAX_SPENT_TICKETS) return "busy" as const;
      spentTickets.set(jti, expiresAt);
      return "spent" as const;
    });

  // Untraced: a step of the issue spans, which cover it.
  const signPayload = Effect.fnUntraced(function* (json: string) {
    const payload = Base64Url.encode(json);
    return `${payload}.${yield* signer.sign(payload)}`;
  });

  /**
   * The JSON a `<payload>.<signature>` credential signed with this server's key carries.
   * Untraced: a step of the verify spans, which cover it.
   */
  const readSigned = Effect.fnUntraced(function* (signed: string) {
    const [payload, signature, ...rest] = signed.split(".");
    if (!payload || !signature || rest.length > 0) {
      return yield* new SessionCredentialInvalidError({ reason: "malformed" });
    }
    if (!(yield* signer.verify(payload, signature))) {
      return yield* new SessionCredentialInvalidError({ reason: "signature" });
    }
    const json = Base64Url.decodeString(payload);
    if (Result.isFailure(json)) {
      return yield* new SessionCredentialInvalidError({ reason: "claims", cause: json.failure });
    }
    return json.success;
  });

  /** Marks a live session as seen, and returns it. Untraced: a step of the verify spans. */
  const touchLive = Effect.fnUntraced(function* (id: AuthSessionId, now: number) {
    const rows = yield* sql`
      UPDATE auth_sessions SET last_seen_at = ${now}
      WHERE id = ${id} AND revoked_at IS NULL AND expires_at > ${now}
      RETURNING id, subject, method, label, scopes, created_at, expires_at, last_seen_at
    `;
    if (rows[0] === undefined) {
      return yield* new SessionCredentialInvalidError({ reason: "inactive" });
    }
    return yield* toStoredSession(rows[0]);
  });

  const issue = Effect.fn("SessionStore.issue")(function* (input: IssueSessionInput) {
    const id = AuthSessionId.make(yield* random.uuidV4());
    const now = yield* Clock.currentTimeMillis;
    const tokenExpiresAt = now + Duration.toMillis(input.ttl ?? DEFAULT_SESSION_TTL);
    const expiresAt =
      input.renewalWindow === undefined
        ? tokenExpiresAt
        : now + Duration.toMillis(input.renewalWindow);
    const claims: SessionClaims = {
      v: 1,
      kind: "session",
      sid: id,
      sub: input.subject,
      method: input.method,
      ...(input.renewalWindow === undefined ? {} : { rnw: 1 }),
      iat: now,
      exp: tokenExpiresAt,
    };
    const token = `${TOKEN_PREFIX}${yield* signPayload(yield* encodeClaims(claims).pipe(Effect.orDie))}`;
    const insert = sql`
      INSERT INTO auth_sessions
        (id, subject, method, label, scopes, created_at, expires_at, last_seen_at)
      VALUES (
        ${id}, ${input.subject}, ${input.method}, ${input.label},
        ${yield* encodeScopes(input.scopes).pipe(Effect.orDie)}, ${now}, ${expiresAt}, ${now}
      )
    `;
    const revokeLive = (which: Statement.Fragment) =>
      sql`
        UPDATE auth_sessions SET revoked_at = ${now}
        WHERE ${which} AND method = ${input.method}
          AND revoked_at IS NULL AND expires_at > ${now}
        RETURNING id
      `.pipe(Effect.flatMap((rows) => decodeSessionIds(rows).pipe(Effect.orDie)));
    // One transaction, so an earlier session ends only when its successor exists. Uninterruptible
    // up to the notices, so an ended session's open sockets always close.
    yield* Effect.all([
      input.replaceActiveForSubjectAndMethod
        ? revokeLive(sql`subject = ${input.subject}`)
        : Effect.succeed([]),
      input.replaceSessionId === undefined
        ? Effect.succeed([])
        : revokeLive(sql`id = ${input.replaceSessionId}`),
    ]).pipe(
      Effect.tap(() => insert),
      sql.withTransaction,
      Effect.flatMap((replaced) =>
        Effect.forEach(
          new Set(replaced.flat().map((row) => row.id)),
          (replacedId) => PubSub.publish(revocations, replacedId),
          { discard: true },
        ),
      ),
      Effect.uninterruptible,
    );
    const session: StoredSession = {
      id,
      subject: input.subject,
      method: input.method,
      label: input.label,
      scopes: input.scopes,
      createdAt: now,
      expiresAt,
      lastSeenAt: now,
    };
    return { session, token: Redacted.make(token) };
  });

  const verify = Effect.fn("SessionStore.verify")(function* (token: string) {
    if (!token.startsWith(TOKEN_PREFIX)) {
      return yield* new SessionCredentialInvalidError({ reason: "malformed" });
    }
    const json = yield* readSigned(token.slice(TOKEN_PREFIX.length));
    const claims = yield* decodeClaims(json).pipe(
      Effect.mapError((cause) => new SessionCredentialInvalidError({ reason: "claims", cause })),
    );
    const now = yield* Clock.currentTimeMillis;
    if (claims.exp <= now) return yield* new SessionCredentialInvalidError({ reason: "expired" });
    return yield* touchLive(claims.sid, now);
  });

  const issueWebSocketTicket = Effect.fn("SessionStore.issueWebSocketTicket")(function* (
    sessionId: AuthSessionId,
    input: { readonly audience: string; readonly ttl?: Duration.Duration },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = now + Duration.toMillis(input.ttl ?? DEFAULT_WEBSOCKET_TICKET_TTL);
    const claims: WebSocketClaims = {
      v: 1,
      kind: "websocket",
      sid: sessionId,
      jti: yield* random.uuidV4(),
      run,
      aud: input.audience,
      iat: now,
      exp: expiresAt,
    };
    const ticket = yield* signPayload(yield* encodeWebSocketClaims(claims).pipe(Effect.orDie));
    return { ticket: Redacted.make(ticket), expiresAt };
  });

  const verifyWebSocketTicket = Effect.fn("SessionStore.verifyWebSocketTicket")(function* (
    ticket: string,
    audience: string,
  ) {
    const json = yield* readSigned(ticket);
    const claims = yield* decodeWebSocketClaims(json).pipe(
      Effect.mapError((cause) => new SessionCredentialInvalidError({ reason: "claims", cause })),
    );
    const now = yield* Clock.currentTimeMillis;
    if (claims.exp <= now) return yield* new SessionCredentialInvalidError({ reason: "expired" });
    if (claims.aud !== audience) {
      return yield* new SessionCredentialInvalidError({ reason: "audience" });
    }
    if (claims.run !== run) {
      return yield* new SessionCredentialInvalidError({ reason: "restarted" });
    }
    const session = yield* touchLive(claims.sid, now);
    const spent = yield* spendTicket(claims.jti, claims.exp, now);
    if (spent !== "spent") return yield* new SessionCredentialInvalidError({ reason: spent });
    return session;
  });

  const listActive = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql`
      SELECT id, subject, method, label, scopes, created_at, expires_at, last_seen_at
      FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ${now} ORDER BY created_at
    `;
    return yield* Effect.forEach(rows, toStoredSession);
  }).pipe(Effect.withSpan("SessionStore.listActive"));

  // Uninterruptible: a revocation committed without its notice would leave open sockets open.
  const revoke = Effect.fn("SessionStore.revoke")(function* (id: AuthSessionId) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql`
      UPDATE auth_sessions SET revoked_at = ${now}
      WHERE id = ${id} AND revoked_at IS NULL AND expires_at > ${now}
      RETURNING id
    `;
    if (rows.length === 0) return false;
    yield* PubSub.publish(revocations, id);
    return true;
  }, Effect.uninterruptible);

  // Untraced: a wait for the whole life of a socket, which the socket's request span covers.
  const untilExpired = Effect.fnUntraced(function* (expiresAt: number) {
    while (true) {
      const remaining = expiresAt - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return;
      yield* Effect.sleep(Duration.min(Duration.millis(remaining), EXPIRY_CHECK_INTERVAL));
    }
  });

  const watchInvalidations = Effect.map(
    PubSub.subscribe(revocations),
    (subscription) => (session: Pick<StoredSession, "id" | "expiresAt">) =>
      Effect.raceFirst(
        Stream.fromSubscription(subscription).pipe(
          Stream.filter((revoked) => revoked === session.id),
          Stream.runHead,
          Effect.asVoid,
        ),
        untilExpired(session.expiresAt),
      ),
  );

  const pruneEnded = Effect.gen(function* () {
    const cutoff = yield* settledCutoff;
    return yield* deleteInBatches(sql`
      DELETE FROM auth_sessions
      WHERE id IN (
        SELECT id FROM auth_sessions WHERE revoked_at < ${cutoff} OR expires_at < ${cutoff}
        LIMIT ${PRUNE_BATCH_SIZE}
      )
      RETURNING id
    `);
  }).pipe(Effect.withSpan("SessionStore.pruneEnded"));

  return SessionStore.of({
    issue,
    verify,
    issueWebSocketTicket,
    verifyWebSocketTicket,
    listActive,
    revoke,
    watchInvalidations,
    pruneEnded,
  });
});

export const layer = Layer.effect(SessionStore, make);
