// Adapted from T3 Code (MIT): apps/server/src/auth/PairingGrantStore.ts.
import { ALL_AUTH_SCOPES, AuthScope, ServerAuthBootstrapMethod } from "@toolspell/contracts";
import { isValidDesktopBootstrapToken } from "@toolspell/shared/desktopBootstrapToken";
import { formatSecretToken, SECRET_TOKEN_BYTES } from "@toolspell/shared/secretToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ServerConfig } from "../config.ts";
import { deleteInBatches, PRUNE_BATCH_SIZE, settledCutoff } from "../persistence/retention.ts";

export const PAIRING_GRANT_TTL = Duration.minutes(10);
/** How long a launcher's own token works when it sends no secret to derive fresh ones from. */
export const DESKTOP_BOOTSTRAP_TOKEN_TTL = Duration.hours(24);
/** Who the desktop app's grant, and the sessions it opens, are for. */
export const DESKTOP_BOOTSTRAP_SUBJECT = "desktop-bootstrap";

export class PairingFailedError extends Schema.TaggedError<PairingFailedError>()(
  "PairingFailedError",
  {},
) {
  override get message() {
    return "This pairing link is invalid, expired or already used.";
  }
}

/** A one-time grant without its token, which only the response that created it ever holds. */
export interface PairingGrantRecord {
  readonly id: string;
  readonly method: ServerAuthBootstrapMethod;
  /** Who the grant is for, such as a pairing link or the startup link; its session inherits it. */
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthScope>;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface PairingGrantInput {
  readonly method: ServerAuthBootstrapMethod;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthScope>;
}

/** An `auth_pairing_grants` row, without the token hash. */
export const GrantRow = Schema.Struct({
  id: Schema.String,
  method: ServerAuthBootstrapMethod,
  subject: Schema.String,
  scopes: Schema.fromJsonString(Schema.Array(AuthScope)),
  created_at: Schema.Number,
  expires_at: Schema.Number,
});
const decodeGrantRow = Schema.decodeUnknownEffect(GrantRow);
const encodeScopes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(AuthScope)));

const toRecord = (row: unknown) =>
  decodeGrantRow(row).pipe(
    Effect.orDie,
    Effect.map((grant): PairingGrantRecord => ({
      id: grant.id,
      method: grant.method,
      subject: grant.subject,
      scopes: grant.scopes,
      createdAt: grant.created_at,
      expiresAt: grant.expires_at,
    })),
  );

/**
 * One-time tokens that open a session. They are stored only as SHA-256 hashes, so neither the
 * database nor a listing can give one back. The desktop app's credential is the exception: it
 * stays usable while the app runs, so the app can sign in again, and never touches the database.
 */
export class PairingGrantStore extends Context.Service<
  PairingGrantStore,
  {
    readonly issue: (
      input: PairingGrantInput,
    ) => Effect.Effect<
      { readonly grant: PairingGrantRecord; readonly token: string },
      SqlError.SqlError
    >;
    /**
     * Spends a live pairing token, once. The desktop app's credential works only where
     * `acceptDesktopCredential` says so: the token exchange takes it, a cookie sign-in never does.
     */
    readonly consume: (
      token: string,
      options?: { readonly acceptDesktopCredential?: boolean },
    ) => Effect.Effect<PairingGrantInput, PairingFailedError | SqlError.SqlError>;
    readonly listActive: Effect.Effect<ReadonlyArray<PairingGrantRecord>, SqlError.SqlError>;
    /** Whether a live grant was revoked. */
    readonly revoke: (id: string) => Effect.Effect<boolean, SqlError.SqlError>;
    /** Deletes grants spent, revoked, or expired longer than the retention ago. */
    readonly pruneEnded: Effect.Effect<number, SqlError.SqlError>;
  }
>()("toolspell/auth/PairingGrantStore") {}

const DESKTOP_GRANT: PairingGrantInput = {
  method: "desktop-bootstrap",
  subject: DESKTOP_BOOTSTRAP_SUBJECT,
  scopes: ALL_AUTH_SCOPES,
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const hash = (token: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(token));

  const launcherTokenHash = yield* Effect.transposeOption(
    Option.map(config.bootstrapToken, (token) => hash(Redacted.value(token))),
  );
  const startedAt = yield* Clock.currentTimeMillis;

  /**
   * With a secret, the launcher derives a fresh token per time window, its own token being one of
   * them. Without one, its token works for a day after the server starts. Untraced: a step of
   * `consume`, whose span covers it.
   */
  const isDesktopToken = Effect.fnUntraced(function* (
    token: string,
    tokenHash: string,
    now: number,
  ) {
    if (Option.isSome(config.bootstrapSecret)) {
      return yield* isValidDesktopBootstrapToken(
        Redacted.value(config.bootstrapSecret.value),
        token,
        now,
      ).pipe(Effect.provideService(Mac.Mac, mac));
    }
    return (
      Option.isSome(launcherTokenHash) &&
      tokenHash === launcherTokenHash.value &&
      now < startedAt + Duration.toMillis(DESKTOP_BOOTSTRAP_TOKEN_TTL)
    );
  });

  const issue = Effect.fn("PairingGrantStore.issue")(function* (input: PairingGrantInput) {
    const token = formatSecretToken("pair", yield* random.randomBytes(SECRET_TOKEN_BYTES));
    const now = yield* Clock.currentTimeMillis;
    const grant: PairingGrantRecord = {
      id: yield* random.uuidV4(),
      ...input,
      createdAt: now,
      expiresAt: now + Duration.toMillis(PAIRING_GRANT_TTL),
    };
    yield* sql`
      INSERT INTO auth_pairing_grants
        (id, token_hash, method, subject, scopes, created_at, expires_at)
      VALUES (
        ${grant.id}, ${yield* hash(token)}, ${grant.method}, ${grant.subject},
        ${yield* encodeScopes(grant.scopes).pipe(Effect.orDie)}, ${now}, ${grant.expiresAt}
      )
    `;
    return { grant, token };
  });

  const consume = Effect.fn("PairingGrantStore.consume")(function* (
    token: string,
    options?: { readonly acceptDesktopCredential?: boolean },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const tokenHash = yield* hash(token);
    if (
      options?.acceptDesktopCredential === true &&
      (yield* isDesktopToken(token, tokenHash, now))
    ) {
      return DESKTOP_GRANT;
    }
    // One statement checks and spends, so two racing requests cannot both pair.
    const rows = yield* sql`
      UPDATE auth_pairing_grants SET consumed_at = ${now}
      WHERE token_hash = ${tokenHash}
        AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ${now}
      RETURNING id, method, subject, scopes, created_at, expires_at
    `;
    if (rows[0] === undefined) return yield* new PairingFailedError();
    const { method, subject, scopes } = yield* toRecord(rows[0]);
    return { method, subject, scopes } satisfies PairingGrantInput;
  });

  const listActive = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql`
      SELECT id, method, subject, scopes, created_at, expires_at FROM auth_pairing_grants
      WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ${now}
      ORDER BY created_at
    `;
    return yield* Effect.forEach(rows, toRecord);
  }).pipe(Effect.withSpan("PairingGrantStore.listActive"));

  const revoke = Effect.fn("PairingGrantStore.revoke")(function* (id: string) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql`
      UPDATE auth_pairing_grants SET revoked_at = ${now}
      WHERE id = ${id} AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ${now}
      RETURNING id
    `;
    return rows.length > 0;
  });

  const pruneEnded = Effect.gen(function* () {
    const cutoff = yield* settledCutoff;
    return yield* deleteInBatches(sql`
      DELETE FROM auth_pairing_grants
      WHERE id IN (
        SELECT id FROM auth_pairing_grants
        WHERE consumed_at < ${cutoff} OR revoked_at < ${cutoff} OR expires_at < ${cutoff}
        LIMIT ${PRUNE_BATCH_SIZE}
      )
      RETURNING id
    `);
  }).pipe(Effect.withSpan("PairingGrantStore.pruneEnded"));

  return PairingGrantStore.of({ issue, consume, listActive, revoke, pruneEnded });
});

export const layer = Layer.effect(PairingGrantStore, make);
