# Configuration

Toolspell's environment variables are defined once, in
[`@toolspell/shared/config`](../../packages/shared/src/config.ts), as Effect `Config`s
(the evals keep their own). There are two groups:

- **Settings** are what a person sets. [`.env.example`](../../.env.example) lists exactly these,
  and a test fails when the two drift.
- **Launch values** are what a launcher sets for the one process it starts, such as the desktop
  launch mode. Nobody sets them by hand, and `.env` cannot supply them. A reader removes the ones its own children would misread.

Each process reads its environment in one place: the server in
[`bin.ts`](../../apps/server/src/bin.ts), desktop main in
[`DesktopConfig.ts`](../../apps/desktop/src/app/DesktopConfig.ts), scripts in [`lib/env.ts`](../../scripts/lib/env.ts).
Effect code that needs the raw process environment or arguments, rather than a declared value,
gets them from [`HostProcess.ts`](../../packages/shared/src/HostProcess.ts) (`Environment`,
`Arguments`): desktop main detects its launch mode from them and passes that environment on to
the server it spawns.
`node/no-process-env` fails lint outside these modules and the root Vite config, except in dev and
CI scripts: they pass their environment on to tools, and worktree setup runs before any dependency
is installed.

## Precedence

A command-line flag beats the environment, which beats `.env`, which beats the default.

`.env` exists only for development. It is read from the checkout root, never the working directory,
and a missing file is fine. Worktrees link the main checkout's `.env`, so a value set once reaches
every worktree. The dev runner still sets the home, host and port itself, so a `TOOLSPELL_HOME`
there only reaches a direct `node apps/server/src/bin.ts` run. An installed server, a packaged app,
and the web Vite config read no `.env`: an installed build has no checkout, and Vite's values all
come from the dev runner.

## Secrets

- A secret-shaped name (a `SECRET`, `TOKEN`, `PASSWORD` or `KEY` segment, not ending in `_FILE`,
  `_FD` and the like) is read with `Config.Redacted`, so logs and errors print `<redacted>`.
  `toolspell/require-redacted-secret-config` enforces it for `Config` calls, and a test in
  [`config.test.ts`](../../packages/shared/src/config.test.ts) for the shared definitions. Unwrap with `Redacted.value` only
  where the value is used. A value can be a secret under a harmless name, such as
  `TOOLSPELL_OTLP_HEADERS`, which carries a collector's API key; read it with `Config.Redacted`
  too.
- A launcher hands a secret it creates to its child over a file descriptor or a file, never the
  environment, which every grandchild inherits and process listings can show. The desktop app
  sends the server its bootstrap secret and token in the bootstrap message on fd 3
  ([Environment authentication](environment-auth.md#who-can-grant-what)). The one exception is
  the dev runner's per-run `TOOLSPELL_DEV_WEB_SECRET`, a dev-only value the desktop app deletes
  from its environment before it starts the server.
- Launchers pass on the environment they inherited, so a secret exported in the shell reaches
  every process they start. The dev runner is the exception: it withholds secret-shaped variables
  that no config declares from the dev servers, using the lint rule's name matching. It removes
  only those names, not everything outside an allowlist, because tools rely on variables no list
  would anticipate (`NODE_OPTIONS`, proxies, certificates, locale).
- **Dev secrets** are a maintainer's keys for working on Toolspell, such as the eval's model
  access. They live in the gitignored `.env`, never in the repository.
  **User secrets** are what a person gives a running Toolspell to do its work. They belong to the
  environment's own state in the Toolspell home, entered through a client, never in environment
  variables or `.env`.

## Origins

No server origin goes into the web bundle ([AGENTS.md rule 3](../../AGENTS.md#four-ways-to-hurt-yourself)).
The web Vite config reads its ports and host from the dev runner for its own proxy and bundles
none of them.
