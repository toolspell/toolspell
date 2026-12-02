# Connection runtime

Every client shares one connection owner per environment in
[`packages/client-runtime`](../../packages/client-runtime/src/connection). Clients supply platform
services and UI; views read atoms. Keeping reconnects and session checks here prevents competing
reconnect loops when several views need the same server.

## One runtime, platform layers

An app composes the client runtime once, as one layer, and every Atom runtime derives from it
([web](../../apps/web/src/lib/runtime.ts)). The platform provides what differs between clients as
layers ([browser](../../apps/web/src/connection/platform.ts)): the HTTP client, the WebSocket
constructor, the key-value store for device preferences and the changes other tabs make to it, the
primary environment's target, network reports, and connection wakeups. The desktop app's window
uses the browser's layers, so both clients get the same signals. Code in `client-runtime` never
reaches for a browser global, so tests run it on fakes and the clock on `TestClock`.

## Environments

The [registry](../../packages/client-runtime/src/connection/registry.ts) keys connections by the
environment id the server's descriptor reports, each with its own supervisor in its own scope.
Today it holds one entry, the primary environment that served the client: the page origin in a
browser, and in the desktop app the address its bridge hands out once the app's server is ready
([desktop target](../../apps/web/src/connection/desktopPrimary.ts)). The desktop target waits for
that server however long it takes to start, such as through a database upgrade, so only the
server's answer is timed. Until the target answers who it is, the client asks again with the
supervisor's backoff and attempt timeout, so a server that was down at page load is found without
a click.

Every connection attempt reads the descriptor again, unless a host check read the same
environment's there in the last five seconds over HTTPS (a plain-http address can reach another
machine after a network change). When another environment answers at the target, such as a server reinstalled on a new database, the client registers that one and closes
the old entry; views keyed by the old id start over from a snapshot, since its cursors mean nothing
to the new environment.

## Targets and credentials

A target is where an environment answers (an HTTP and a WebSocket base URL) plus the credential
this client proves its session with ([endpoint](../../packages/client-runtime/src/environment/endpoint.ts),
[credential](../../packages/client-runtime/src/authorization/credential.ts)):

- **Cookie**: a browser on the server's origin. The session is an HttpOnly cookie its scripts never
  read, and the browser sends it with every request and socket upgrade.
- **Bearer**: any other client, such as the desktop app. A token provider hands out the session
  token, which goes in the `Authorization` header of every typed HTTP call. A socket upgrade cannot
  carry that header from a browser engine, and a token in a URL would land in logs, so each
  connect first mints a single-use ticket (`POST /api/auth/websocket-ticket/rpc`) and opens
  `/ws?ticket=`. A ticket lasts minutes and the server refuses one it has seen, so a retry never
  reuses one.

A refusal means different things per credential. A cookie client without a session needs a
pairing link, or the desktop app when the server's auth descriptor takes no pairing links. A
bearer client's refused token is the provider's to replace: a 401 asks it once for a fresh token
and repeats the request, and an attempt whose session check still fails backs off like any
transient failure. It never shows a pairing screen.

## Access before transport

Each attempt first asks the server over HTTP whether it speaks the same protocol and whether this
client has a session ([resolver](../../packages/client-runtime/src/connection/resolver.ts)), then
mints a bearer client's ticket. An unpaired or outdated client gets a clear screen instead of a
socket that fails forever. Every reconnect repeats the check, so a revoked device or an updated
server shows up without a reload. Pairing makes every connection check again: one may have checked
before the new session existed and would otherwise wait as unpaired.

## One retry owner

The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the only owner of
connects and retries. Preparing an attempt and opening its socket are single tries: Effect's
socket RPC client is the transport, with its own retries off, and a session never reopens its
socket. Transient failures wait out capped exponential backoff with jitter, which resets once a
session stays up; the first loss of a live session retries almost at once. An unpaired or
incompatible answer would repeat, so the supervisor waits for an explicit retry or a wakeup.

A retry, a wakeup, or an offline report while connected probes the live session instead of
replacing it, so a healthy socket stays; only a probe that goes unanswered, or is answered by
another environment or session than the attempt prepared, replaces the session, and its
replacement starts at once. A new session's first answer is checked the same way; a mismatch there
backs off like any failed attempt. A socket that died without a close event would otherwise hold a
request until the ping timeout, so a request no frame follows within two one-second checks probes
too, and while a probe waits (except the forgiving one when the app comes back into view) the
supervisor asks the host afresh over HTTP: a host that answers while the socket stays silent, for
500 ms nearby or 2.5 s farther away, ends the session before the probe deadline. A probe's reply
can wait behind a long answer on a slow link, so data other than pongs arriving since the last
deadline sets another one; pongs alone do not, since a wedged server still answers pings. Device
reports (visibility, network, `online` and `offline`) are hints: an offline report is often wrong,
as for a server on the same machine, so none of them ever parks the connection. A tab coming back
into view starts the retry ladder over; a hidden tab sends nothing, so a tab nobody looks at backs
off instead of retrying every few seconds. The
[supervisor](../../packages/client-runtime/src/connection/supervisor.ts) holds the probe deadlines.

Views never retry the transport. They follow the supervisor's current session and resubscribe from
their cursor on each new one and when the app comes back into view. A stream that ends on its own
session (a dropped stream, a server that found the client too slow) resubscribes after a delay that
doubles from 250 ms up to 30 seconds and does not reset on the replay, so a busy server is not
hammered; it starts over with the next session or wakeup. A denial, a server defect, or protocol
data the client cannot decode would fail the same way again, so it ends the view, and the page
shows the failure in place of the data or over its last data, with a manual retry. A view's
subscription runs while something reads it and for a few minutes after the last reader leaves, so
a page opened again shows its data at once and its subscription carries on, instead of starting
over from a snapshot.

A socket opening is not evidence that the data is current. Each view has its own state: a snapshot
or the events after its cursor. Labeling a view's failure "reconnecting" would promise a transport
retry that never happens.

## Cursors

A view stores the sequence of the last event it applied and resumes from it after a reconnect,
instead of reloading everything. The server subscribes before reading, so no commit falls between
the replay and the live feed. The client skips replayed events at or below its cursor
([`views.ts`](../../packages/client-runtime/src/state/views.ts)). Never advance a cursor beyond the
data actually applied.

## Mutations

Reconnection does not replay mutations, and a call without a live session fails at once. Commands
carry a client-generated `commandId`, and the server answers a retried command with its original
result, so a caller that retries after a dropped socket cannot apply a command twice. A request the
server leaves unanswered for long says so in a toast
([`requestLatency.ts`](../../packages/client-runtime/src/state/requestLatency.ts)); subscriptions
stay open by design and never count.

## Versions

The protocol version gates the connection: a client cannot talk to a server on another one. Within
one protocol, a server older than the client only gets a notice the user can dismiss, since the
client may offer what that server lacks ([`versionSkew.ts`](../../apps/web/src/versionSkew.ts)); a
newer server is no mismatch.

## Errors users see

Transport errors name sockets, URLs, and decoders, which tells a user nothing. The UI shows them as
a lost connection ([`transport.ts`](../../packages/client-runtime/src/errors/transport.ts)); the
connection status says what is happening. Protocol data the client cannot decode is no lost
connection: the wire works and a reconnect fails the same way, so the UI asks for an update.
