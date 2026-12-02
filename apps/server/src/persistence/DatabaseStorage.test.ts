// Adapted from T3 Code (MIT): apps/server/src/persistence/DatabaseStorage.test.ts.
import { assert, describe, it } from "@effect/vitest";
import { CommandId, JobId, WorkspaceId } from "@toolspell/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { EffectWorker } from "../core/EffectWorker.ts";
import { Orchestrator } from "../core/Orchestrator.ts";
import { Runner } from "../runners/Runner.ts";
import { layerServicesTest } from "../testkit.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import { SETTLED_RETENTION } from "./retention.ts";

const completingRunner = Layer.succeed(Runner, {
  run: () => Stream.make({ type: "completed" as const, output: "done" }),
});

const layer = DatabaseStorage.layer.pipe(Layer.provideMerge(layerServicesTest(completingRunner)));

const count = (query: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe<{ readonly count: number }>(`SELECT COUNT(*) AS count FROM ${query}`),
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

const tableCounts = Effect.all({
  succeededEffects: count("outbox WHERE status = 'succeeded'"),
  failedEffects: count("outbox WHERE status = 'failed'"),
  receipts: count("command_receipts"),
  events: count("events"),
  sessions: count("auth_sessions"),
  pairingGrants: count("auth_pairing_grants"),
});

const freePages = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
).pipe(Effect.map((rows) => rows[0]?.freelist_count ?? 0));

describe("database storage", () => {
  it.effect("retention deletes settled rows of each table once they are a week old", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orchestrator = yield* Orchestrator;
      const sessions = yield* SessionStore.SessionStore;
      const grants = yield* PairingGrantStore.PairingGrantStore;
      const workspaceId = WorkspaceId.make("w1");
      yield* orchestrator.dispatch({
        type: "workspace.create",
        commandId: CommandId.make("c-create"),
        workspaceId,
        name: "Main",
      });
      yield* orchestrator.dispatch({
        type: "job.start",
        commandId: CommandId.make("c-start"),
        jobId: JobId.make("j1"),
        workspaceId,
        input: "go",
      });
      yield* (yield* EffectWorker).drain;
      // The first and the last wait for an admin, however old, an effect this build cannot decode
      // included: a newer build may run it. The second starts a job that already finished, which
      // no retry can run, so it goes like a succeeded row.
      yield* sql`
        INSERT INTO outbox (
          entity, type, payload, status, attempt_count, available_at, created_at, updated_at,
          completed_at
        )
        VALUES
          ('job:j2', 'job.cancel', '{"type":"job.cancel","jobId":"j2"}', 'failed', 5, 0, 0, 0, 0),
          (
            'job:j1', 'job.run', '{"type":"job.run","jobId":"j1","workspaceId":"w1","input":"go"}',
            'failed', 5, 0, 0, 0, 0
          ),
          ('job:j3', 'job.unknown', '{}', 'failed', 1, 0, 0, 0, 0)
      `;
      const session = { subject: "test", method: "bearer-access-token", scopes: ["read"] } as const;
      yield* sessions.issue({ ...session, label: "live" });
      const revoked = yield* sessions.issue({ ...session, label: "revoked" });
      yield* sessions.revoke(revoked.session.id);
      const grant = { method: "one-time-token", subject: "test", scopes: ["read"] } as const;
      yield* grants.issue(grant);
      yield* grants.consume((yield* grants.issue(grant)).token);
      const seeded = yield* tableCounts;
      assert.isAbove(seeded.succeededEffects, 0);
      assert.isAbove(seeded.events, 1);
      assert.deepInclude(seeded, { receipts: 2, sessions: 2, pairingGrants: 2, failedEffects: 3 });

      // Events left the replay window a day after the first pass marked them; the newest stays.
      yield* TestClock.adjust(Duration.subtract(SETTLED_RETENTION, Duration.days(1)));
      assert.deepStrictEqual(yield* tableCounts, { ...seeded, events: 1 });

      yield* TestClock.adjust(Duration.days(2));
      assert.deepStrictEqual(yield* tableCounts, {
        succeededEffects: 0,
        failedEffects: 2,
        receipts: 0,
        events: 1,
        sessions: 1,
        pairingGrants: 0,
      });
      assert.deepStrictEqual(yield* sql`SELECT entity, type FROM outbox WHERE status = 'failed'`, [
        { entity: "job:j2", type: "job.cancel" },
        { entity: "job:j3", type: "job.unknown" },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reclaims free pages a minute after start, a bounded number per pass", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE discarded (value BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (zeroblob(6291456))`;
      yield* sql`DROP TABLE discarded`;
      const before = yield* freePages;
      assert.isAbove(before, 1024);

      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(yield* freePages, before);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* freePages, before - 1024);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* freePages, 0);
    }).pipe(Effect.provide(layer)),
  );
});
