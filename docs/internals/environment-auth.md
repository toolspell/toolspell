# Environment authentication

The environment issues its own sessions and enforces their scopes. Nothing outside it, such as a
client label or device metadata, has an authorization role. The model follows T3 Code's; see
[`EnvironmentAuth.ts`](../../apps/server/src/auth/EnvironmentAuth.ts) for how its stores fit
together.

## Pairing

A pairing grant is a one-time token that expires after 10 minutes. It is stored only as a SHA-256
hash, so neither the database nor a listing can give it back. Spending a grant is one statement,
so two racing requests cannot both pair. See
[`PairingGrantStore.ts`](../../apps/server/src/auth/PairingGrantStore.ts).

A browser spends it at `/api/auth/pair`, which opens a session with the grant's scopes and sets
the session token as an HttpOnly, SameSite=Strict cookie that expires with the session, so browser
JavaScript never holds the credential. A browser that pairs again ends the session its cookie
carried in the same transaction, so re-pairing does not pile up sessions. A client that is not a
browser spends a grant at `/oauth/token` instead (below).

A pairing link carries its token in the URL fragment, which browsers never send to a server, so it
stays out of logs. The web client exchanges it before the first render and removes it from history;
in the desktop app, which never pairs, it ignores the fragment.

The access read model never returns pairing secrets. Only the response that creates a grant holds
the raw token; otherwise read access to the session list would become a way to acquire another
client's authority.

## Origins

Cookies do not isolate ports, so SameSite alone does not stop a page on another localhost port
from riding the session. Pairing, the socket upgrade, and every request the cookie authenticates
refuse a browser `Origin` other than the configured web origin, the server itself, the desktop
app's origins (`DESKTOP_APP_ORIGINS`, its custom schemes), and the extra origins set in
`TOOLSPELL_DEV_ALLOWED_ORIGINS`. A request without `Origin` comes from a client that is not a
browser, which has no ambient cookie to abuse. The cookie name is derived from the server's home,
so servers sharing a host (parallel worktrees) keep separate sessions. See
[`origin.ts`](../../apps/server/src/auth/origin.ts).

## Bearer tokens and tickets

A client that is not a browser, such as the CLI or a remote environment's client, trades a
bootstrap credential at `POST /oauth/token` (OAuth 2.0 Token Exchange, form-encoded) for the same
session token a cookie would carry, in the response body, and sends it as
`Authorization: Bearer <token>`. The route never sets a cookie, and like every response that
carries a credential it is sent with `Cache-Control: no-store`. A `scope` parameter narrows the
session: the exchange intersects the requested scopes with the grant's, dropping names this server
does not know, and fails before spending the grant if none remain. When a request carries both a
cookie and a bearer token, the cookie wins; a cookie the server refuses, such as a stale one,
leaves the bearer token to authenticate it.

A browser cannot set headers on a WebSocket, so a bearer client never puts its long-lived token in
a socket URL. It mints a ticket at `POST /api/auth/websocket-ticket/rpc` and opens the socket with
`?ticket=` (`WS_TICKET_QUERY_PARAM`). A ticket is signed claims of kind `websocket` with the session
key, names its session, its route (`rpc`, also from the bare route) and its id, and lasts five
minutes; the upgrade checks the signature, expiry, route and that the session is still live, and
binds the socket to that session, so revocation and expiry close it like any other. The server
remembers each ticket it admitted until it expires and refuses it a second time (T3 Code accepts a
ticket again within its five minutes). So a ticket copied from a log after its socket opened
opens nothing, but one a proxy records before the server sees it works once, for whoever presents
it first, until it expires. The memory is the process's own, so a ticket names the server run that
issued it, and a restart, which forgets what was admitted, refuses every earlier ticket. A ticket
is not an ambient credential, so the upgrade accepts it from any origin. Request traces redact it.

The token route, the ticket routes and session and ticket claims carry T3 Code's slots for DPoP
(proof-of-possession: an optional `dpop` header and a `jkt` claim). Until DPoP lands, a `DPoP`
authorization is no credential, so a proof-bound request never falls back to bearer.

## Cross-origin requests

Bearer clients on other origins, such as a remote environment's web client, carry no cookie, so the
HTTP API answers any origin without credentials (`Access-Control-Allow-Origin: *`); a browser shows
such an answer to no credentialed request. In development, where Vite and the desktop window call
the server from origins of their own, a request from the dev web origin, a desktop origin or an
extra dev origin gets a credentialed answer for that origin instead, any other origin the same
wildcard answer, and every answer varies by `Origin`. Either way a cookie never authenticates a
page on another origin. See `browserApiCors` in [`http.ts`](../../apps/server/src/http.ts).

## Session tokens

A session token is signed claims, `tspell_sess_<base64url(claims)>.<HMAC-SHA256 signature>`,
backed by a session row. Authorization reads the row's scopes, never the token's, and a revoked or
expired row ends the token at once. See [`SessionStore.ts`](../../apps/server/src/auth/SessionStore.ts).

The signing key is 32 random bytes in the home's `userdata/secrets`, never in the database, so a
copied database cannot be used to sign in. The directory is private to the server's OS user (0700,
the key file 0600). The server and CLI commands share the key, so it is created once, by whichever
needs it first, and never replaced. A running server keeps the key it read when it started, so
deleting the file signs every device out only once the server restarts; until then, CLI commands
beside it refuse to run instead of creating a key it would not know. See
[`ServerSecretStore.ts`](../../apps/server/src/auth/ServerSecretStore.ts).

The `tspell_pair_` and `tspell_sess_` prefixes let a secret scanner recognize a leaked token;
authorization never trusts them.

## Expiry and renewal

Sessions last 30 days. Every RPC call reads the wall clock for its session's expiry, since the
timer that closes an expired session's sockets stands still while the machine sleeps; that timer
also checks the clock again every minute. As in T3 Code, only a plain pairing-link session whose
client holds a DPoP
proof key may renew itself (a short token, kept alive within a 30-day window while used). Desktop
and CLI sessions never renew, so revoking or rotating their credential still cuts them off. With no
DPoP client yet, no session renews; the rule is `isSelfRenewing` in
[`EnvironmentAuth.ts`](../../apps/server/src/auth/EnvironmentAuth.ts).

## Auth policy

Before a client holds a session, it learns how the server admits clients from the auth descriptor
in the session check and the environment descriptor: a policy, the bootstrap methods (pairing link,
desktop bootstrap) and the session methods it accepts (cookie, bearer). Any website can read the
environment descriptor, so it names the host only to a session, or under `remote-reachable`, where
clients tell environments apart before they pair. The policy follows from the server's mode and
the interface it binds
([`EnvironmentAuthPolicy.ts`](../../apps/server/src/auth/EnvironmentAuthPolicy.ts)):

- `desktop-managed-local`: the desktop app's own server on loopback. It takes only the desktop
  credential, never a pairing link: browsers and other devices use a server started from a
  terminal.
- `loopback-browser`: a server only this machine reaches.
- `remote-reachable`: any other bind address, a host name included, since it resolves through DNS.

## Who can grant what

Whoever starts a server on a machine owns it: the server prints an admin pairing link at startup,
and `toolspell pair` mints one from the same machine, unless the server takes no pairing links.

A launcher such as the desktop app signs itself in instead. Its typed bootstrap message on an
inherited pipe (fd 3), not an environment variable, which every child process would inherit and
process listings could show, carries a secret the app creates fresh for each server run and keeps
only in memory, and a token derived from it. The server accepts, as an admin credential, the token
derived for the current 12-hour window, the previous one, and the next one for clock lag
([`desktopBootstrapToken.ts`](../../packages/shared/src/desktopBootstrapToken.ts)), so the app can
sign in again for as long as the run lasts, and no token works for more than a day and a half. A
fresh secret per run means a token sent to the port just after a run exited, which another local
process may have taken, opens no later run. A launcher
that sends no secret has its token accepted for a day. Neither touches the database. Only the token
route takes this credential; the pairing route refuses it, so a reusable admin credential never
travels in a page URL. Each desktop sign-in ends the app's earlier desktop session and closes its
sockets, so launches and reloads do not pile up admin sessions.

The desktop app's main process signs its window in: once a run is ready, it trades a token it
derives at that moment at `/oauth/token` and hands the bearer token to the window over IPC
([`DesktopLocalEnvironmentAuth.ts`](../../apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts)).
It hands the token out only while a run is ready, so asking for it is how the window waits for its
server. It keeps the token, so reloads and server restarts share one session, and exchanges again
only for a token the window reports refused, such as an expired or revoked one, however long the
app has run. A signed-out window would sign straight back in, so the web client offers no self
sign-out there, and a revoked desktop session is followed by one new one.

A paired device creates further links from Settings. A device can grant at most the scopes it has;
creating a link needs `admin`, and the server must take pairing links, so the desktop app offers
none. A link names the origin that served the page. Listings show the startup link too, marked as
such, so a leaked one can be revoked before it expires.

From the server's machine, `toolspell auth session list|revoke` and
`toolspell auth pairing list|revoke` manage access without a client
([`cli/auth.ts`](../../apps/server/src/cli/auth.ts)). They read and write the home's database
beside its running server, or under the home lock when none runs, and never create a home. A
session revoke goes through the running server, so it closes that session's open sockets: the
command signs in with a bearer token for a two-minute admin session, issued with the home's signing
key, and revokes it when done.

## Every call is checked

A successful WebSocket upgrade grants no extra authority. Every RPC declares a required scope in
[`RPC_REQUIRED_SCOPES`](../../packages/contracts/src/rpc.ts), and the
[`RpcAuthorization`](../../apps/server/src/auth/RpcAuthorization.ts) middleware checks it before
any handler runs. A method missing from the table fails closed: only `admin` may call it. The
record type makes a new method without a scope a type error.

## Revocation holds

Revoking a session stops future requests and closes that session's open sockets, and so does its
expiry. A client whose session ended lands on the pairing screen at its next check. Revoking
another session needs `admin`; any session may end itself with `auth.signOut`, which takes the
session from the socket's authentication and has no payload, so it cannot reach another session.

## Compatibility

Scope changes must not prevent older clients from connecting. Stored grants and sessions are never
expanded when scopes change; after the first release, a split scope needs a migration that keeps
existing sessions within their original authority. Until then, stored sessions change in place,
without one. Clients hold session tokens for weeks, so their claims are stored data too
([`StoredFormats.test.ts`](../../apps/server/src/core/StoredFormats.test.ts)). Tickets last
minutes and are not.
