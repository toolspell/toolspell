// Adapted from T3 Code (MIT): apps/server/src/auth/PairingGrantStore.test.ts.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ALL_AUTH_SCOPES, STANDARD_AUTH_SCOPES } from "@toolspell/contracts";
import {
  currentDesktopBootstrapToken,
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
} from "@toolspell/shared/desktopBootstrapToken";
import { secretTokenPrefix } from "@toolspell/shared/secretToken";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as FakeRunner from "../runners/FakeRunner.ts";
import { layerServicesTest } from "../testkit.ts";
import {
  DESKTOP_BOOTSTRAP_SUBJECT,
  DESKTOP_BOOTSTRAP_TOKEN_TTL,
  PAIRING_GRANT_TTL,
  PairingGrantStore,
} from "./PairingGrantStore.ts";

const link = {
  method: "one-time-token",
  subject: "one-time-token",
  scopes: STANDARD_AUTH_SCOPES,
} as const;

const consumeFailure = (token: string, options?: { readonly acceptDesktopCredential?: boolean }) =>
  Effect.flatMap(PairingGrantStore, (grants) => grants.consume(token, options)).pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
  );

// A fresh database per test, so listings see only that test's grants.
const layer = layerServicesTest(FakeRunner.layer());

describe("pairing grants", () => {
  it.effect("are spent once, and neither the database nor a listing holds the token", () =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore;
      const sql = yield* SqlClient.SqlClient;
      const { grant, token } = yield* grants.issue(link);
      assert.match(token, /^tspell_pair_[0-9a-f]{64}$/); // naming-allow: the token format
      assert.deepStrictEqual(yield* grants.listActive, [grant]);
      const stored = yield* sql`SELECT * FROM auth_pairing_grants WHERE id = ${grant.id}`;
      assert.notInclude(JSON.stringify(stored), token.slice(secretTokenPrefix("pair").length));

      assert.deepStrictEqual(yield* grants.consume(token), {
        method: grant.method,
        subject: grant.subject,
        scopes: grant.scopes,
      });
      assert.strictEqual(yield* consumeFailure(token), "PairingFailedError");
      assert.deepStrictEqual(yield* grants.listActive, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("expire", () =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore;
      const { token } = yield* grants.issue(link);
      yield* TestClock.adjust(PAIRING_GRANT_TTL);
      assert.strictEqual(yield* consumeFailure(token), "PairingFailedError");
      assert.deepStrictEqual(yield* grants.listActive, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("cannot be spent once revoked, and a spent one cannot be revoked", () =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore;
      const revoked = yield* grants.issue(link);
      assert.isTrue(yield* grants.revoke(revoked.grant.id));
      assert.isFalse(yield* grants.revoke(revoked.grant.id));
      assert.strictEqual(yield* consumeFailure(revoked.token), "PairingFailedError");

      const spent = yield* grants.issue(link);
      yield* grants.consume(spent.token);
      assert.isFalse(yield* grants.revoke(spent.grant.id));
    }).pipe(Effect.provide(layer)),
  );
});

const desktopGrant = {
  method: "desktop-bootstrap",
  subject: DESKTOP_BOOTSTRAP_SUBJECT,
  scopes: ALL_AUTH_SCOPES,
};
const SECRET = "launch-secret";
const WINDOW = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;
const asDesktop = { acceptDesktopCredential: true };

describe("the desktop app's credential", () => {
  it.effect.each([
    { name: "two windows back", window: -2, accepted: false },
    { name: "the previous window", window: -1, accepted: true },
    { name: "the current window", window: 0, accepted: true },
    { name: "the next window, for clock lag", window: 1, accepted: true },
    { name: "two windows ahead", window: 2, accepted: false },
  ])("derived for $name works: $accepted", ({ window, accepted }) =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore;
      yield* TestClock.setTime(10 * WINDOW + WINDOW / 2);
      const token = yield* currentDesktopBootstrapToken(SECRET, (10 + window) * WINDOW);
      if (!accepted) {
        assert.strictEqual(yield* consumeFailure(token, asDesktop), "PairingFailedError");
        return;
      }
      // It stays usable, so the app can sign in again while it runs.
      assert.deepStrictEqual(yield* grants.consume(token, asDesktop), desktopGrant);
      assert.deepStrictEqual(yield* grants.consume(token, asDesktop), desktopGrant);
      assert.deepStrictEqual(yield* grants.listActive, []);
      // Only where the caller takes it: a cookie sign-in never does.
      assert.strictEqual(yield* consumeFailure(token), "PairingFailedError");
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerServicesTest(FakeRunner.layer(), {
            bootstrapSecret: Option.some(Redacted.make(SECRET)),
            bootstrapToken: Option.some(Redacted.make("launcher-token")),
          }),
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("without a secret, is the launcher's own token, for a day", () =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore;
      assert.deepStrictEqual(yield* grants.consume("launcher-token", asDesktop), desktopGrant);
      assert.deepStrictEqual(yield* grants.consume("launcher-token", asDesktop), desktopGrant);
      assert.strictEqual(yield* consumeFailure("launcher-token"), "PairingFailedError");
      yield* TestClock.adjust(DESKTOP_BOOTSTRAP_TOKEN_TTL);
      assert.strictEqual(yield* consumeFailure("launcher-token", asDesktop), "PairingFailedError");
    }).pipe(
      Effect.provide(
        layerServicesTest(FakeRunner.layer(), {
          bootstrapToken: Option.some(Redacted.make("launcher-token")),
        }),
      ),
    ),
  );

  it.effect("with a secret, is never the launcher's token itself", () =>
    consumeFailure("launcher-token", asDesktop).pipe(
      Effect.map((failure) => assert.strictEqual(failure, "PairingFailedError")),
      Effect.provide(
        layerServicesTest(FakeRunner.layer(), {
          bootstrapSecret: Option.some(Redacted.make(SECRET)),
          bootstrapToken: Option.some(Redacted.make("launcher-token")),
        }),
      ),
    ),
  );
});
