# Toolspell

Toolspell is a server that owns state and execution, with web and desktop clients that control it over
authenticated WebSocket RPC. The desktop app bundles the server; every client, local or remote,
reaches it the same way.

## Principles

- Prefer ambitious ideas, simple systems, and software that feels obvious. Do not preserve
  complexity just because it already exists. Do not introduce machinery because it looks
  architecturally impressive. Understand the real constraint, then fight for the smallest model
  that makes the correct behavior unsurprising.
- Measure twice, cut once, and yagni. Fight scope creep. Honor the developer's intent in a minimal
  and realistic way.
- Yagni cuts features, never the strength of a solution. What you adopt from T3 Code stays as
  strong as theirs; what you invent stays as small as it can be. Before you build, show in a
  short block of its own what you leave out, what you improve on T3 Code and why, and what you
  weaken. Weakening needs the maintainer's OK.
- Treat this file as good defaults, not hard rules; the developer's preferences override it. If a
  rule fights the task in front of you, say so loudly and get a human sign-off before breaking it.
- Performance is a feature. Watch what crosses the socket, what re-renders, and what animates.
- Security matters, but do not over-index on it for dev-only or maintainer-only features. Before a
  security audit or triaging a report, read [SECURITY.md](SECURITY.md).
- The name is one word: Toolspell in text people read, `toolspell` in commands, packages,
  folders, and identifiers, never `TS`. `vp run check:naming` enforces
  [Naming](docs/internals/naming.md).

## Glossary

- **you**: the agent reading this file. **we** and **maintainers**: the people building Toolspell.
- **user**: the person using Toolspell. **client**: the web or desktop UI.
- **environment**: one running Toolspell server and the machine, files, and state it owns.
- **workspace** and **job**: the placeholder domain. A workspace owns jobs; a runner executes a job.

The [glossary](docs/internals/glossary.md) has the full vocabulary.

## Ways to hurt yourself

You may be running inside a live Toolspell or T3 Code instance, controlled remotely. Be careful
with data, dev servers, and processes that may belong to the session you run in.

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching
   a name, path, or worktree string. Your own agent process has this worktree's path in its argv,
   and the machine may run other dev servers. Kill only a PID you captured at spawn, or the owner of
   your port from `lsof -nP -iTCP:<port> -sTCP:LISTEN` after `lsof -p <pid>` shows its cwd is your
   worktree.
2. **Writing to the live install.** `~/.toolspell/userdata` is the developer's real Toolspell data.
   Reading and copying from it are fine. Never start a server against it, never open it
   read-write, never clean it up.
3. **Baking in origins.** Never add a server URL to the web bundle, such as a `VITE_*` variable for
   the HTTP or WebSocket origin. Dev is single-origin: Vite proxies `/api`, `/oauth`, `/ws`,
   `/health`, and `/.well-known/toolspell`. A baked localhost silently breaks every remote browser.
4. **Standing in your own way.** A hook or deny rule applies to your own session as soon as its
   config exists. Build and test a guard in a scratch directory with its own config, enable it in
   the checkout last, and never route around one that blocks you; say so instead. Changed
   instructions, skills and roles load only in a new session: decide on purpose whether to follow
   the new text yourself right away, and say which you did.

## Hit every surface

A change that works on the path you tested and is missing everywhere else is the most common defect.
Before calling work done, say which of these applied:

- **Entry points.** A behavior reachable from one page is often reachable from Settings or another
  view too. Fixing one is not fixing the feature.
- **Clients.** Web and desktop (which wraps web and adds a small preload bridge). Shared client
  logic lives in `packages/client-runtime`.
- **Contracts.** Anything crossing the wire is typed in `packages/contracts`. Change the schema and
  the server and every client follow. Responses must stay decodable by older clients. Until the
  first release, stored records, events, and outbox effects change in place, without migrations;
  after it, they gain fields only as optional, or ship a migration that rewrites their rows.
- **Scopes.** Every RPC declares `read`, `operate`, or `admin` in `RPC_REQUIRED_SCOPES`. The server
  stays authoritative; a client check only hides UI.
- **Reverse states.** If you added a way in, add the way out and the way to see it. Pairing needs
  revoking. A one-way door is a bug.
- **Stacked PRs.** A GitHub workflow or check on PRs runs for every layer of a stack. Follow
  [GitHub workflows](docs/operations/development.md#github-workflows).
- **Docs.** Check whether the change makes existing guidance inaccurate. Apply the
  [documentation rules](#documentation) before adding anything.

## Dev servers

[Development](docs/operations/development.md) covers dev processes, ports, homes, and pairing.

- `vp` wraps the toolchain (Vite, Vitest, Oxlint, Oxfmt, pnpm). `vp <command>` runs a built-in;
  `vp run <script>` runs a `package.json` script. `vp i` installs.
- Worktree setup runs in the background. While `.toolspell/setup-running` names a live PID, wait
  for it and do not run `vp i`. It ends with `.toolspell/setup-done` or `.toolspell/setup-failed`
  (with the error tail); with no marker at all, run `vp i` yourself.
- `vp run dev` starts server and web. State lives in the checkout's gitignored `.toolspell`, never
  in `~/.toolspell`; so does `node apps/server/src/bin.ts` run from a checkout. `--host <host>`
  exposes Vite to other devices. Read the real ports from the `[dev-runner]` line. The server
  prints a one-time admin `pairingUrl:` line: open the full URL once in an unpaired browser.
  `node apps/server/src/bin.ts pair --admin` prints a fresh one.
- Start the desktop app only as `vp run dev:desktop --background`: it runs with no window or Dock
  icon, and you drive it over CDP with the
  [test-toolspell-app](.agents/skills/test-toolspell-app/SKILL.md) skill. Never pass
  `--foreground` without asking the maintainer, who works on the same screen.
- Run dev servers and builds from your own shell, never detached (`nohup`, `setsid`, `tmux`,
  `systemd-run`) unless the user asks; detached servers run for weeks and fill memory.
- When you are done, stop what you started, by the PID or task you tracked (rule 1). `vp` does not
  pass SIGTERM on, so signalling the `vp run dev` PID alone leaves Vite and the server running;
  the dev runner signals its whole process group.
- Need a second checkout? `git worktree add` it next to this one, not in `/tmp`. Remove it when
  done; worktrees T3 Code made are its to clean up.

## Test data

An empty database is a bad test. Create meaningful workspaces and jobs through the app, or copy
data in from another dev home. Copy in, never symlink: data flows one way, into your sandbox,
never back out. See [SQLite fixtures](.agents/skills/test-toolspell-app/references/sqlite-fixtures.md)
before writing rows directly. Never put real user data (names, paths, tokens) in test fixtures or
screenshots.

## Verifying

- Before you push, run `vp run check:changed`. It runs format, lint, knip, typecheck, and every
  test of the packages a change affects and their dependents, plus the agent-docs check, for files
  changed against the merge base with `main` plus uncommitted and untracked files. On `main` it
  checks only uncommitted files; pass a ref such as `HEAD~1` to check commits.
- While you iterate, run `vp test run <files>` from the repository root. Each file runs with its
  package's config, web browser tests included. For big files, add `-t "<name>"`.
- `vp run typecheck` caches per package. Each package runs `effect-tsgo tsrs --noEmit`, the native
  TypeScript checker with Effect's diagnostics built in.
- Run `node -e` snippets from `apps/server` or the owning package. `effect` does not resolve from
  the repository root.
- **Do not run repo-wide checks** (`vp run ready`, `vp run -r test`) unless asked. CI runs the
  full suites on every PR; `main` changes only through a squash-merged PR.
- Before you write or review a test, read [Testing](docs/internals/testing.md). The short version:
  - Test behavior that can break, at the lowest layer that fails on `main`. Extend an existing case
    or table before you add one. Backend behavior changes ship with focused tests.
  - A logic, data, state, or protocol bug gets a failing test first; a purely visual bug gets
    before and after captures instead.
  - Never wait on sleeps, polling, or timeouts: drain the effect worker or await the event,
    `Deferred`, or queue item that marks the milestone. `it.effect` runs on a `TestClock`.
  - Web browser tests render with `await using screen = await render(...)`. Lint enforces the
    mechanical rules (`toolspell/*` test rules).
- Dependencies use exact versions (`1.2.3`, never `^` or `~`); shared ones live in the pnpm
  catalog. pnpm installs a version only once it is a day old.
- Never commit a secret. A deliberate fake secret carries `gitleaks:allow` on its line, with the
  reason.
- To enforce a rule mechanically, pick the guard by what it reads: a rule in
  `oxlint-plugin-toolspell` for a pattern inside one JS or TS file; a script or test for a check
  across several files, for files Oxlint does not read (Markdown, YAML, HTML, JSON), or for whether
  files exist (`scripts/check-naming.ts`, `apps/web/src/optimizeDeps.test.ts`). A deliberate
  exception always carries a written reason.
- User-visible changes get one integrated pass in a real client: the
  [test-toolspell-app](.agents/skills/test-toolspell-app/SKILL.md) skill. The primary agent does
  this once after integrating. Subagents do not launch their own dev servers.

## Pull requests

- Never make a PR unless the developer explicitly asks.
- Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md); triage them with the
  [contribution-triage](.agents/skills/contribution-triage/SKILL.md) skill.
- Conventional commit titles, plain language: `fix(web): job list no longer flickers on reconnect`.
- Body: the problem in a sentence or two, how you fixed it, then the template's Surfaces section.
  End with the model and harness that did the work.
- UI changes need before and after images; motion or timing needs a short video. Upload evidence to
  the PR; never commit PR-only screenshots or assets.
- CI and the review bots are a safety net, not your first check. Catch problems locally first with
  `vp run check:changed`, a review of your own diff, or a local peer review by another agent, so a
  PR does not loop through CI and bot reviews.
- Codex reviews every push against a small limit, so collect review fixes into one push. Ask for
  `@codex review` only after a significant change since its last review: new behavior, a redesign
  of reviewed logic, or a change to auth, stored formats, or the wire protocol.
- A PR is ready once you have read every review, bodies included, and answered each finding in its
  thread; then add `pr:merge-ready` ([Merge ready](docs/operations/development.md#merge-ready)). A
  push removes it.
- Review findings beyond the task, issue, or PR scope are not automatically this PR's work. Weigh
  whether one matters now; ask when in doubt. Code adapted from T3 Code is not exempt: "T3 does
  the same" is no reason to decline a finding; T3 has bugs too.

## Code Review Rules

Review each changed file against the doc that owns its rules, and read that doc first:

- TypeScript in `apps/` and `packages/`: `docs/internals/effect-services.md`
- Components and CSS in `apps/web/src`: `docs/internals/web-ui.md`
- Contracts and stored events: `docs/internals/overview.md` (wire compatibility, replayable events)
- Tests: `docs/internals/testing.md`; ask for a test only as it allows.
- Auth, pairing, and RPC scopes: the trust model in `SECURITY.md`

## Documentation

Most code changes need no doc change; agents can read the code.

- `AGENTS.md` and skill and role descriptions load in every session. Add a rule only if it
  changes behavior often, and put details behind a link. Propose a new or changed rule to the
  maintainer before making it; a correction that keeps an existing sentence true needs no
  proposal, and follow [Agent context](docs/internals/agent-context.md) for where it belongs. Their
  bytes are budgeted in `scripts/agent-context-budget.json`; growth needs the maintainer's OK. A
  changed skill description or eval case needs a fresh [skill eval](evals/README.md) receipt.
- `docs/internals/`: decisions and their reasons, cross-component constraints, traps the source
  hides. Ask what a maintainer would get wrong without it; if the code answers that, leave it out.
  A reason local to one spot goes in a code comment.
- `docs/user/`: tasks, in the product's voice, without implementation details.
  `docs/operations/`: maintainer setup and debugging.
- Never document features, fields, control flow, file catalogs, or PR summaries; types, tests, and
  code already record them. Link to source instead of copying it.
- When a documented decision changes, rewrite or remove the old text instead of appending. A new
  page needs a distinct, durable reason.
- No em dashes in markdown. Use a colon, comma, or parentheses.

## Plans and work artifacts

Do not commit implementation plans, research notes, or agent scratch files. Keep temporary
material outside the worktree. A merged PR is the implementation record.

## How it works

Clients send typed WebSocket requests. A command goes to the
[orchestrator](apps/server/src/core/Orchestrator.ts), which serializes commands and asks the pure
[decider](apps/server/src/core/Decider.ts) for events and outbox effects. The
[event sink](apps/server/src/core/EventSink.ts) commits the events, the projections, the command
receipt, and the outbox in one SQLite transaction, then publishes. The
[effect worker](apps/server/src/core/EffectWorker.ts) runs outbox effects through a
[runner](apps/server/src/runners/Runner.ts) and feeds results back as commands. Subscriptions send
a snapshot or the events after a client's cursor, then live events.

Architecture and its constraints: [overview](docs/internals/overview.md).

## Where code lives

- `apps/server`: HTTP and WebSocket transport, the event-sourced core, auth, persistence, runners.
  Read [Effect services](docs/internals/effect-services.md) before adding server code.
- `apps/web`: React and Vite UI. `apps/desktop`: the Electron shell around it.
- `packages/contracts`: Effect Schema contracts and small pure helpers, such as the shared event
  reducers. No heavy runtime logic.
- `packages/shared`: runtime helpers shared by server, desktop and web, one subpath export per
  module.
- `packages/client-runtime`: connection, reconnect, and live views shared by every client.
- `oxlint-plugin-toolspell`: the repo's own lint rules. `scripts`: dev runner and checks.
- `.repos/<package>`: committed source of a key dependency at its installed version (today
  Effect: read `.repos/effect/LLMS.md` before writing Effect code, `MIGRATION.md` for Effect 3
  habits that changed in 4, `packages/*/test` for real API usage). Never edit or import from it.
- `.reference-apps/<app>`: other products to learn from, gitignored. Before designing something
  another product has likely solved, use that app's `reference-<app>` skill, and fetch an app
  only when the task needs it. Read it there, never from another checkout of it on this machine,
  which may be a fork or at another commit.

## Taste

- Complexity belongs at the adapter boundary. The decider stays pure, the UI stays dumb.
- Server features are services; transports stay thin. An RPC handler or HTTP route decodes input,
  calls one service method, and maps errors.
- Client mutations go through runtime functions in `packages/client-runtime`. Views read atoms.
- `apps/web/src/components/ui` exports own their look: pick a `variant` or `size`, put layout
  classes on the parent (`shadcn/no-restyle`; [Web UI](docs/internals/web-ui.md)).
- Reusable Effect functions use `Effect.fn("Service.operation")` with a stable span name, not a
  function wrapping `Effect.gen` (`toolspell/prefer-effect-fn`).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, an external quirk, or an invariant the
  code can't show, in one line where you can and four at most. Don't restate names, narrate
  steps, record history, or explain the fix you just made; the PR carries that
  (`toolspell/no-low-value-comments`).
- React effects are for synchronizing with something outside React. Derive in render and act in
  handlers instead of syncing state. One that stays says why with
  `// oxlint-disable-next-line toolspell/no-unreasoned-state-sync -- <why>`.
- React Compiler memoizes `apps/web`: no `useMemo`, `useCallback`, or `try` with `finally` in
  components. The coverage test fails on any skipped function.
- Users notice a dropped frame, a lying spinner, and a stale label. No continuously repainting
  animations or `transition-all`, and reduced motion holds
  ([Motion](docs/internals/web-ui.md#motion)).
