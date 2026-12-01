# Security

## Report a vulnerability

Report it privately through
[GitHub's private vulnerability reporting](https://github.com/toolspell/toolspell/security/advisories/new),
the **Report a vulnerability** button on the repository's Security tab. Do not open a public
issue, PR, or discussion about it.

Include the commit you tested, which boundary below the finding crosses, and the shortest steps or
test that show it. We answer in the advisory, fix confirmed findings there, and credit you in the
published advisory unless you ask us not to. Until there are releases, only the latest `main` is
supported.

The rest of this file is for agents and maintainers auditing Toolspell or triaging a report. It
says who is trusted with what, which boundaries a real finding crosses, and what is intended. The
reasoning lives in [environment auth](docs/internals/environment-auth.md) and the
[architecture overview](docs/internals/overview.md).

## The model in one paragraph

An environment is a Toolspell server running as an OS user. Clients get authority by pairing, which
issues a scoped session. Security work here is about who can get a session, what each kind of
session can reach, and whether revocation and grant ceilings hold. Runners execute with the
server user's privileges; what a runner may do is a product decision per runner, not a session
boundary.

## Principals

| Principal                               | How it gets in                                            | What it may do                                                                                                         |
| --------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Anyone who reaches the port             | Network                                                   | Load the web client, read `/health` and the environment descriptor, check its own session, pair with a one-time token. |
| Admin client                            | Startup link, `toolspell pair --admin`, desktop bootstrap | Everything, including pairing devices and revoking sessions.                                                           |
| Read and operate client                 | A link from Settings, `toolspell pair`                    | Only the RPCs its scopes allow. Can never widen its own grant.                                                         |
| The server's OS user                    | Local shell                                               | Everything; it owns the data directory and the signing key, so `toolspell auth` needs no credential.                   |
| Rendered content (job input and output) | Shown by clients                                          | Untrusted text. It must never run script in the app's origin or reach Electron IPC.                                    |

## A real finding crosses one of these

1. An unauthenticated request reaches anything beyond the web client's static files, `/health`, the
   environment descriptor, the session check, and pairing (the pair and token routes).
2. A session calls an RPC its scopes do not allow, ends another session without `admin`, or a
   device grants more than it holds.
3. A pairing token works twice, after expiry, on a server whose auth policy takes no pairing links
   (the desktop app's), or is recoverable from stored data. A session token
   or WebSocket ticket is forged, or signs in with a copy of the database but not the home's
   secrets directory. A desktop bootstrap token works outside its time windows, without the
   run's secret, or anywhere but the token route.
4. A session keeps working after revocation or expiry, including an already open socket.
5. A credential leaks into logs, URLs sent to the server, process listings, or child environments.
6. Rendered content runs script in the app's origin or reaches the desktop preload bridge.
7. The desktop window navigates to, or loads, an origin other than its own app origin, or its
   bearer token reaches anything but the server the app started.
8. A page from another origin, including another port on the same host, opens the socket, pairs,
   reads a response with credentials, or is authenticated by the session cookie.

## Intended

- Whoever can run commands as the server's OS user owns the server; `toolspell pair` and
  `toolspell auth` need no credential.
- The server binds to loopback by default. Exposing it with `--host` is the user's choice; use a
  trusted network such as a tailnet.
- A session lasts 30 days and does not renew itself. Revocation ends a lost device's access sooner.
- The desktop app's bootstrap token works repeatedly while its server runs: it is derived from a
  secret the app keeps in memory for one server run, and works for at most a day and a half.
- A WebSocket ticket travels in the socket URL. It opens one socket of its session, once, within
  five minutes, and request traces redact it.
- Any origin may read the HTTP API without credentials, so bearer clients on other origins work.
  Credentialed answers go only to the development origins.

## Where enforcement lives

- Pairing and sessions: [`EnvironmentAuth.ts`](apps/server/src/auth/EnvironmentAuth.ts) (cookie
  and bearer credentials, the token exchange),
  [`PairingGrantStore.ts`](apps/server/src/auth/PairingGrantStore.ts),
  [`desktopBootstrapToken.ts`](packages/shared/src/desktopBootstrapToken.ts) (the desktop app's
  derived tokens),
  [`SessionStore.ts`](apps/server/src/auth/SessionStore.ts) (signed tokens and tickets, expiry,
  revocation), [`ServerSecretStore.ts`](apps/server/src/auth/ServerSecretStore.ts) (the signing
  key), [`origin.ts`](apps/server/src/auth/origin.ts) (trusted browser origins),
  [`auth/http.ts`](apps/server/src/auth/http.ts),
  [`environmentHttp.ts`](packages/contracts/src/environmentHttp.ts) (which routes check the origin
  or need a session)
- Access from the server's machine: [`cli/auth.ts`](apps/server/src/cli/auth.ts),
  [`cli/pair.ts`](apps/server/src/cli/pair.ts),
  [`cli/runningServer.ts`](apps/server/src/cli/runningServer.ts) (the CLI's admin session for a
  running server)
- Per-call scopes: [`RpcAuthorization.ts`](apps/server/src/auth/RpcAuthorization.ts), [`rpc.ts`](packages/contracts/src/rpc.ts)
- Socket admission and revocation: [`ws.ts`](apps/server/src/ws.ts)
- Cross-origin reads, trace redaction, and client span uploads (`operate` scope):
  [`http.ts`](apps/server/src/http.ts), [`server.ts`](apps/server/src/server.ts)
- Credentials kept out of logs and the trace file:
  [`redaction.ts`](packages/shared/src/redaction.ts) (`redactCredentials`),
  [`observability.ts`](packages/shared/src/observability.ts) (applies it to spans),
  [`ServerLogger.ts`](apps/server/src/observability/ServerLogger.ts)
- Desktop window isolation: [`DesktopWindow.ts`](apps/desktop/src/window/DesktopWindow.ts)
  (sandbox, navigation and redirects), [`ElectronSession.ts`](apps/desktop/src/electron/ElectronSession.ts)
  (web permission requests denied), [`DesktopIpc.ts`](apps/desktop/src/ipc/DesktopIpc.ts) (sender
  checks), [`desktopIpc.ts`](packages/contracts/src/desktopIpc.ts) (payload schemas),
  [`preload.ts`](apps/desktop/src/preload.ts)
- Desktop loads only its own app and talks only to its own server:
  [`ElectronProtocol.ts`](apps/desktop/src/electron/ElectronProtocol.ts) (the app's scheme: the
  built client, or dev Vite once it proved itself),
  [`readiness.ts`](apps/desktop/src/backend/readiness.ts) (the spawned server's ready signal, Vite's
  proof in development), [`DesktopApp.ts`](apps/desktop/src/app/DesktopApp.ts) (no request to the
  server's origin before it),
  [`DesktopLocalEnvironmentAuth.ts`](apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts) (the
  bearer token, exchanged only with a ready run),
  [`RemoteRequestHeaders.ts`](apps/desktop/src/window/RemoteRequestHeaders.ts) (strips the
  window's synthetic `Origin` and `Sec-Fetch-*` headers from its requests in production)
- Content Security Policy on the served app: [`http.ts`](apps/server/src/http.ts), and in the
  desktop app [`ElectronProtocol.ts`](apps/desktop/src/electron/ElectronProtocol.ts), both from
  [`webClientHeaders.ts`](packages/shared/src/webClientHeaders.ts)

## How to audit and triage

- Name the precondition first. If a chain starts with "the attacker holds an admin session", it is
  a new vulnerability only if it outlives revocation (4) or shows how the session leaks (5).
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Verifying](AGENTS.md#verifying) describes. Do not run a proof of concept against
  `~/.toolspell/userdata` or any live environment. Use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory outside the worktree
  and read proofs of concept before running anything.
- Fix a confirmed finding in the advisory's temporary private fork, not in a public PR. Keep
  advisory details out of public commits until the fix ships.
- When a boundary here changes, update this file, the internal doc that explains it, and the
  summary in [`.coderabbit.config.ts`](.coderabbit.config.ts) in the same change. When an
  enforcement point moves, also update the review bots' path lists: `AUTH_PATHS` there and
  [`.macroscope/approvability.md`](.macroscope/approvability.md).
