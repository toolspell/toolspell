import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Until the first release this migration changes in place; after it, add a new file instead.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at INTEGER NOT NULL,
      type TEXT NOT NULL,
      workspace_id TEXT,
      payload TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX events_workspace ON events (workspace_id, sequence)`;
  // Named marks of the event log's maintenance, such as the sequence it pruned through.
  yield* sql`
    CREATE TABLE event_log_marks (
      name TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  // A rejected command is recorded too, so a retry with its id gets the same answer. `entity`
  // is the record the command targets, such as `job:<id>`.
  yield* sql`
    CREATE TABLE command_receipts (
      command_id TEXT PRIMARY KEY,
      entity TEXT NOT NULL,
      command_type TEXT NOT NULL,
      status TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      error TEXT,
      recorded_at INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX command_receipts_recorded ON command_receipts (recorded_at)`;
  // `status` is pending, running (claimed by `lease_owner`), succeeded, or failed. Rows of one
  // entity run in id order.
  yield* sql`
    CREATE TABLE outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL,
      available_at INTEGER NOT NULL,
      lease_owner TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX outbox_pending ON outbox (available_at, id) WHERE status = 'pending'`;
  yield* sql`
    CREATE INDEX outbox_active ON outbox (entity, id) WHERE status IN ('pending', 'running')
  `;
  yield* sql`CREATE INDEX outbox_failed ON outbox (id) WHERE status = 'failed'`;
  yield* sql`
    CREATE INDEX outbox_succeeded ON outbox (completed_at) WHERE status = 'succeeded'
  `;
  // Projections store each record as JSON, plus the columns queries filter on.
  yield* sql`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces (id),
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX jobs_workspace ON jobs (workspace_id, created_at)`;
  yield* sql`CREATE INDEX jobs_status ON jobs (status)`;
  // Pairing tokens are stored only as hashes. Session tokens are signed with a key kept outside
  // the database, so neither table lets a copy of it sign in.
  yield* sql`
    CREATE TABLE auth_pairing_grants (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL,
      subject TEXT NOT NULL,
      scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      revoked_at INTEGER
    )
  `;
  yield* sql`
    CREATE TABLE auth_sessions (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      method TEXT NOT NULL,
      label TEXT NOT NULL,
      scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER
    )
  `;
});
