# Observability

The server logs to its console, writes its spans to a local trace file, and can export traces,
logs and metrics to an OpenTelemetry collector. The settings below go in the environment or a
checkout's `.env` ([Configuration](../internals/configuration.md)); `.env.example` lists them.

## Logs

The server prints log lines at `TOOLSPELL_LOG_LEVEL` and above (`Error`, `Warn`, `Info`, `Debug`,
`Trace`; default `Info`). Causes print in full, with their stack, and every log line passes a
redaction that replaces socket tickets, pairing and access tokens, and `Bearer` or `DPoP`
credentials with `<redacted>`. A log written inside a span also becomes an event of that span in
the trace file. The database upgrade's start, step, and finish lines print at any level, since the
desktop app reads them to wait for a long upgrade.

Every 30 seconds the server samples its own process: resident memory, heap, CPU, event loop
utilization and delay, and the count of handles keeping the loop alive. The readings are a `Debug`
line (`server resources`) and metrics (`toolspell_server_*`). An event loop stall over 2 seconds
is a warning, a root span `server.eventLoop.stall`, and a line in
`<home>/userdata/logs/event-loop-stalls.ndjson`; stalls during the first sample, which covers
startup, are not reported.

## Trace file

The server writes every span it ends to `<home>/userdata/logs/server.trace.ndjson`, one JSON
object per line; in dev that is `.toolspell/userdata/logs/` in the checkout.

- A file rotates before it passes `TOOLSPELL_TRACE_MAX_BYTES` (default 10 MiB).
  `server.trace.ndjson.1` is the newest rotated file; `TOOLSPELL_TRACE_MAX_FILES` (default 10)
  are kept, and older ones deleted.
- Spans are written in batches every `TOOLSPELL_TRACE_BATCH_WINDOW_MS` (default 1000) and on
  shutdown. A crash loses at most the last batch. CLI commands write no trace.
- `TOOLSPELL_TRACE_MIN_LEVEL` (default `Info`) drops spans below that level.
- Health checks (`/health`), client span uploads, and the web client's files are not traced: they
  repeat often and would bury the rest.
- Startup records one span per phase, `server.startup.<phase>` (`storage`, which includes the
  migrations, `events`, `worker`, which includes recovering jobs a previous run left running,
  `auth`, `listen`, `runtime-state`, `access`, `ready`).

A line looks like this (shortened):

```json
{
  "name": "EnvironmentAuth.pair",
  "traceId": "4267ab11277af3a39793b21ceb49d906",
  "spanId": "8e87565fa4bbbfa3",
  "parentSpanId": "6f163c8344cd4d96",
  "kind": "internal",
  "startTimeUnixNano": "1795344654853283042",
  "endTimeUnixNano": "1795344654853841417",
  "durationMs": 0.558375,
  "attributes": {},
  "events": [],
  "links": [],
  "exit": { "_tag": "Success" }
}
```

Server spans have `type: "effect-span"`. `exit._tag` is `Success`, `Interrupted`, or `Failure`
with the pretty-printed `cause`. `events`
holds the log lines written inside the span. HTTP requests are `kind: "server"` spans named after
the method, with `http.route` and `http.response.status_code` attributes; SQL statements are
spans with `db.query.text` (placeholders, never values). Strings longer than 1000 characters are
truncated. Spans never carry request bodies, headers, or cookies; keep tokens out of span
attributes and error messages.

Each RPC call is a trace of its own: a root span `ws.rpc.<method>` (such as
`ws.rpc.commands.dispatch`) with `rpc.method`, linked to the span of the socket it came over, which
lasts as long as the connection. A stream call ends when its stream does.

## Client spans

A client sends its own spans to `POST /api/observability/v1/traces` as an OTLP/HTTP JSON export,
with its session's credential; the session needs the `operate` scope, and a request may carry up to
1 MiB. They land in the same trace file with `type: "otlp-span"`, their OTLP `status`, and the
client's `resourceAttributes`, and go on to the OTLP traces collector when one is set. Spans
reach the file and the collector with the same credential redaction as logs.

The web client and the desktop app's window export theirs as `toolspell-web`
([client tracing](../../packages/client-runtime/src/observability/clientTracing.ts)). Only a session
that may `operate` exports, as the endpoint requires; a refusal turns export off until the session
changes, instead of asking again. HTTP calls carry `traceparent` and `b3`, so a server request span
joins the client's trace. Spans leave the client without query strings, where socket tickets travel,
and with credentials redacted, so a collector the client never sees gets no token either.

## OpenTelemetry export

Export is off until a URL is set. Each signal has its own full OTLP/HTTP endpoint:

| Setting                      | Example                            |
| ---------------------------- | ---------------------------------- |
| `TOOLSPELL_OTLP_TRACES_URL`  | `http://localhost:4318/v1/traces`  |
| `TOOLSPELL_OTLP_METRICS_URL` | `http://localhost:4318/v1/metrics` |
| `TOOLSPELL_OTLP_LOGS_URL`    | `http://localhost:4318/v1/logs`    |

`TOOLSPELL_OTLP_PROTOCOL` is `http/json` (default) or `http/protobuf`.
`TOOLSPELL_OTLP_HEADERS` takes `key=value` pairs, comma-separated, with percent-encoded values,
such as a collector's API key; the server treats it as a secret. If it cannot be read, the server
warns and exports nothing. `TOOLSPELL_OTLP_EXPORT_INTERVAL_MS` (default 10000) sets how often a
batch goes out. The trace file keeps every span either way. With a logs URL, log lines go to the
collector as log records instead of span events.

## Status, doctor, and trace summary

Each takes `--home-dir` for a home other than the default.

- `toolspell status` says whether a server runs on the home, with its version, PID, start time,
  origins, and the trace file's path. `--json` prints the same for scripts. It reads only the
  server's runtime file, so it never waits on a busy database.
- `toolspell doctor` reports the server, the database's size and reclaimable space, whether a newer
  version would migrate it, and side effects that failed every attempt. It offers to reclaim
  database space: `--dry-run` only shows the repair, `--fix` applies the recommended one, and in a
  terminal it asks. The repair rewrites the database and refuses while a server runs.
- `toolspell trace summary` counts the spans in the trace file and its rotated files by name, with
  rate, p50, p90, max, interruptions and failures. `--since 30m` limits it to recent spans and
  `--limit` sets how many names it shows.

## Failed side effects

Side effects such as starting a job run after their command committed, and a failing one retries
with a backoff. After 5 attempts it stops and waits, and a job it was starting fails with "The
server could not start this job.". `toolspell outbox list` shows those with their last error, and
`toolspell outbox retry <id>` gives one another 5 attempts. A retry of a job start whose job
already failed is refused, since it would not run the job; start a new job instead. Retention
removes such a row a week after it failed. With the
server running, both go through it, so a retry runs at once; without one, they work on the home's
storage, and the next start runs it. Pass the server's `--home-dir` if it uses another home.

## Damaged database

A server whose database file is damaged, or is not a SQLite database, stops at startup with an
error that names the file. Its home's state lives in `<home>/userdata/state.sqlite`, next to
`state.sqlite-wal` and `state.sqlite-shm`. To recover:

1. Stop the server, or quit the desktop app.
2. Move all three files out of `userdata`, keeping them in case the data matters, or put back a
   copy of all three taken while no server ran.
3. Start again. Without a database, the server creates a new, empty one; paired devices pair
   again, since sessions live in it.

## jq recipes

Run these from the logs directory. `server.trace.ndjson*` includes the rotated files.

Slowest spans:

```bash
jq -s -r 'sort_by(-.durationMs) | .[:20][] | "\(.durationMs)ms \(.name)"' server.trace.ndjson*
```

Failures by span name, most frequent first:

```bash
jq -s -c 'map(select(.exit._tag == "Failure")) | group_by(.name)
  | map({name: .[0].name, count: length}) | sort_by(-.count) | .[]' server.trace.ndjson*
```

The causes of one span's failures:

```bash
jq -r 'select(.name == "EnvironmentAuth.pair" and .exit._tag == "Failure") | .exit.cause' server.trace.ndjson*
```

The trace ids of requests to one route, then one trace in start order:

```bash
jq -r 'select(.attributes["http.route"] == "/api/auth/pair") | .traceId' server.trace.ndjson*
jq -s -r --arg id <traceId> 'map(select(.traceId == $id)) | sort_by(.startTimeUnixNano)
  | .[] | "\(.durationMs)ms \(.name) \(.exit._tag)"' server.trace.ndjson*
```
