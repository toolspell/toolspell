# Architecture

Toolspell keeps execution and state in the environment that owns them. Web and desktop clients
control it over authenticated RPC. A remote client must never substitute its own filesystem,
credentials, or machine state for the environment's. The desktop app bundles a server, but its
window follows the same boundary: it signs in and connects like any other bearer client.

## Ownership boundaries

Runner processes, persistence, and side effects belong to the server. Connection handling and
client state belong in `packages/client-runtime`; clients supply platform services and UI. Keeping
that logic shared prevents reconnect behavior from diverging between clients. See
[connection runtime](./connection-runtime.md).
Runtime helpers that more than one app needs, such as file writes, logging, and configuration,
live in `packages/shared`, one subpath export per module; `packages/contracts` holds schemas,
constants, and small pure helpers only.

The [RPC contract](../../packages/contracts/src/rpc.ts) is the boundary between independently
versioned clients and servers. Subscriptions send the state a client needs, so a client viewing one
workspace does not pay for every workspace's jobs. Authenticating a socket does not authorize every
method on it. See [environment auth](./environment-auth.md).

Clients must not silently fall back to a loopback server when the one they were given is
unreachable. A fallback would show the wrong environment's data as if it were the right one.

## Durable intent and side effects

State is decided as events, and projections are the source of truth once they apply them. The
[orchestrator](../../apps/server/src/core/Orchestrator.ts) decides the commands on one entity (a
workspace or a job) one at a time, under a lock per entity, so commands on different entities
never wait on each other. A decision may read another record only for a fact that never reverts,
such as a workspace existing. The [decider](../../apps/server/src/core/Decider.ts) decides events
without performing I/O. The [event sink](../../apps/server/src/core/EventSink.ts) commits events,
projections, the command receipt, and outbox effects in one database transaction, one commit at a
time, so events publish in sequence order. Subscribers receive events after that commit. This
keeps a projection from getting ahead of the event log.

A receipt records a rejection too, and the entity the command targeted, so a command id answers
the same way every time: a retry gets the recorded result or rejection, and an id reused for
another record is refused.

The [effect worker](../../apps/server/src/core/EffectWorker.ts) performs side effects after intent
has been recorded, then feeds results back into the orchestrator as commands. A command
acknowledgement therefore means the intent committed, not that its follow-up work finished. Keep
external I/O out of command decisions and the database transaction.
The worker leases an [outbox](../../apps/server/src/core/EffectOutbox.ts) row while its handler
runs, a few at once, and runs the rows of one entity in the order they were queued, so a cancel
never overtakes the start it cancels. A failing handler retries with a backoff, so handlers must be
idempotent. After 5 attempts the row fails and waits until an admin retries or discards it
(`outbox.retry`, `outbox.discard`, or `toolspell outbox` on the server's machine); a job whose
start row fails fails with it, so it never stays queued without a reason. When storage cannot
record even that, the row keeps retrying.
A row this build cannot decode fails at once, so it
cannot stall its entity. Rows a stopped server held run again at the next start.

High-rate output stays out of the event log, which records state changes. Job progress goes from
the worker to the [job progress hub](../../apps/server/src/core/JobProgressHub.ts), which keeps
each running job's latest value and sends subscribers coalesced frames
(`jobs.subscribeProgress`). An event and a transaction per report would grow the log and wake
every subscriber for a value whose latest is all that matters.

A subscriber's live events, and the resume page its client has not acknowledged (one item, unless
the page is a single event larger than the whole budget), wait in a
[bounded buffer](../../apps/server/src/core/LiveStreamBudget.ts) of 1.000 items or 8 MiB while
its client reads slowly. Past it, the stream fails with
`LiveStreamBufferError` and the client subscribes again from its cursor, so one stalled client
cannot grow the server's memory.

Effects tied to a lost runner cannot simply replay. When the server starts, jobs left `running`
fail before new work starts; queued jobs still run. Runner reports that arrive after a cancel are
dropped by the decider, not treated as errors.

[Reducers](../../packages/contracts/src/reducers.ts) live in contracts so the server's projections
and every client apply events with the same code. Projections store each record whole, as JSON,
next to the columns queries filter on.

Stored rows have no schema in SQL. Events, outbox effects, and projection records are JSON decoded
against today's contracts: startup and snapshots read the persisted projections, and subscription
resume reads stored events. A projection row that no longer decodes fails every snapshot; an event
or effect that no longer decodes is skipped. Until the first release, a stored record, event, or
outbox effect changes in place, without a migration, and the literal rows in the stored formats test
change with it; after it, it gains fields only as optional, or ships a migration that rewrites its
rows. Add new event types instead
of repurposing one. [Stored formats](../../apps/server/src/core/StoredFormats.test.ts) keeps a
literal row of each.

## Retention and the replay window

Retention bounds every history except failed outbox rows, which stay until an admin retries or
discards them (the start of a finished job excepted, below). Each hour the server's
[database storage](../../apps/server/src/persistence/DatabaseStorage.ts) deletes what outlived its
use: outbox rows a week after they succeeded or failed to start a job that has since finished,
command receipts after a week (retries come within minutes), and sessions and pairing links a week
after they ended. Each minute it hands a bounded number of free pages back with
`PRAGMA incremental_vacuum`, which only a database created with `auto_vacuum = INCREMENTAL`
supports, so the setup switches a new one.

The event log keeps a replay window of at least a day, since projections are the source of truth
and events only serve resumes. A pass prunes through the head the previous pass marked, once that
mark is a day old, and always keeps the newest event, whose sequence is the head cursors compare
with. It records the pruned-through sequence before it deletes anything, and a resume reads that
boundary with each page of events, in one transaction per page: a page cursor below both the
boundary and the head gets a snapshot instead, which clients apply as a reset like any other,
never a replay with a gap.

## Wire compatibility

Clients and servers update independently, so responses tolerate values a client does not know.
Response arrays use `ForwardCompatibleArray`, which drops elements an older client cannot decode
instead of failing the whole response. Clients must use what the server advertises and handle its
absence. A breaking change bumps `PROTOCOL_VERSION`; the server refuses sockets from other versions
with HTTP 426, and clients compare the version on `/health` before connecting.

## One server per home

Two servers on one home would both run the outbox and start every job twice. The
[home lock](../../apps/server/src/persistence/HomeLock.ts) admits one server per home by holding an
exclusive SQLite transaction on `userdata/server.lock.sqlite`. The OS releases it when the process
exits, even by SIGKILL, so a crash never blocks the next start. Never delete that file: a new server
would lock a fresh one while the old server still holds the deleted one. CLI commands that run
beside a live server, such as `pair`, use the storage and auth layers only, never the effect worker.

Only the home's owner migrates its database: the server, or a CLI command that holds the home lock
because no server runs. A command beside a server would otherwise change the schema an older
server runs on; with migrations pending it takes the lock for them, or refuses while a server
holds it, and with none pending it only reads the recorded history. Each migration runs in its own
transaction, so a restart resumes after the last finished one.

The server listens before it opens storage, and answers 503 until its routes attach: while the
database migrates, with the step it is on. The desktop app reads the same steps from the server's
log lines ([`databaseMigrationLog.ts`](../../packages/shared/src/databaseMigrationLog.ts)), shows
them in its window while it waits, and lets an upgrade outlast its readiness budget. Routes still attach
only after every service is built, so no request reaches a handler before its service exists.

## Waiting for asynchronous work

Tests wait on `EffectWorker.drain`, which returns once no outbox work is pending and no job is
running, or on a specific persisted event or `Deferred`. An empty queue alone does not prove the
worker is idle. Production behavior must use persisted state and events, not test instrumentation
or assumptions about elapsed time.

## Desktop

The Electron main process stays small. Anything the server can do belongs in the RPC contract, so
remote clients get it too. New native capability goes behind the typed preload bridge
([`desktop.ts`](../../packages/contracts/src/desktop.ts)): a method in
[`ipc/methods/`](../../apps/desktop/src/ipc/methods) with payload schemas from
[`desktopIpc.ts`](../../packages/contracts/src/desktopIpc.ts), registered through
[`DesktopIpc`](../../apps/desktop/src/ipc/DesktopIpc.ts), which answers only the main window's
top frame showing the app. The web app reads the bridge only through
[`localApi.ts`](../../apps/web/src/localApi.ts) and [`env.ts`](../../apps/web/src/env.ts).

### The window's own origin

The sandboxed window loads `toolspell://app` (`toolspell-dev://app` in development), a privileged
custom scheme the main process serves
([`ElectronProtocol.ts`](../../apps/desktop/src/electron/ElectronProtocol.ts)): the built web client
from the app's files, or in `dev:desktop` the dev runner's Vite. The origin never depends on the
server's port, so the page's storage survives a new one. The page is not on the server's origin,
where a cookie would be cross-site, so the window is a bearer client like any other
([environment auth](./environment-auth.md#who-can-grant-what)). The scheme sets the page's Content
Security Policy as strictly as the server does: an inline script runs only by its hash (in
development hashed from the HTML Vite serves, which carries a module preamble), and `connect-src`
names the server's origin. It answers a reload on any client route with the app, so deep links
survive it.

In `dev:desktop` the scheme forwards to Vite only after Vite answers a fresh challenge with a
secret the dev runner gives it and the app
([`readiness.ts`](../../apps/desktop/src/backend/readiness.ts)). Vite binds `127.0.0.1`, since
`localhost` binds one address family and leaves the other free for another process.

### Launching the server

The app starts the bundled server with Electron's own Node and `--bootstrap-fd 3`, writes one
schema-typed message ([`desktopBootstrap.ts`](../../packages/contracts/src/desktopBootstrap.ts)) on
that inherited pipe and closes it. A pipe, unlike an env var, is not inherited by every child
process or visible in process listings, so it can carry the run's bootstrap secret and token; no
launcher value travels through the environment except `ELECTRON_RUN_AS_NODE`. The message is the
server's only launch configuration and beats its env and the checkout's `.env`, which may name
another port, home or web origin. It names Vite as the web origin in `dev:desktop`, and otherwise
none, so the server's links name its own origin. App and server ship together, so the message needs
no compatibility with older servers.

The app trusts only its own child, never an answer on the port: it picks a port free on every
interface and releases it before the server binds, so another process, even another OS user's, can
take it between runs. The server writes `ServerReady` (the origin it serves) to the ready fd once
it listens. Until the current run has, the bridge gives the window no address and no token, and a
guard cancels the window's requests to the server's origin, so a process holding the port never
receives the bearer token. Waiting for the token is how the web app waits for its server, so a long
database upgrade never times it out; meanwhile it shows the upgrade's step, which the main process
reads from the server's output.

The port is chosen once per launch: a server that dies on its own is restarted on the same port.
The page's `connect-src` and the address the bridge hands out rely on that, and the window keeps
its session while the client reconnects. A recovery window shows the server's output, so a broken
build still reports itself
([`DesktopStartupRecovery.ts`](../../apps/desktop/src/app/DesktopStartupRecovery.ts)). A slow start
is reported there too but never killed: the window connects once the server signals ready.

### Stopping, and one home

The server's stdin is the app's lifeline: closing it is how quit asks the server to stop, and it
closes by itself when the app dies, even by SIGKILL, so finalizers run and the home lock is
released. No app is left then to kill a shutdown that hangs, so the server exits with 1 after the
app's 5 s grace ([`lifeline.ts`](../../apps/server/src/lifeline.ts)).

Before its first server, the app waits a few seconds for the home lock to come free: a quick
relaunch can outrun the previous app's server, which still holds the lock while it stops. If
another server keeps the home, the app says which (PID and port, from its runtime file) and quits.
A server that later exits with 78 (`SERVER_EXIT_CODE_HOME_IN_USE`) gets the same report instead
of a restart.
