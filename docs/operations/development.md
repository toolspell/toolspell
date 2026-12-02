# Development

## First checkout

1. Install [Vite+](https://viteplus.dev/guide/), which provides the `vp` command and the Node
   version pinned in `package.json` (`engines.node`), so no separate Node install is needed.
2. Run `vp i` from the repository root.
3. Run `vp run dev` and open the `pairingUrl:` it prints.

Recommended: the [GitHub CLI](https://cli.github.com/) with the
[gh-stack](https://github.com/github/gh-stack) extension (`gh extension install github/gh-stack`).
The `gh-stack` skill uses it to split work into [stacked PRs](#github-workflows), which needs
write access to the repository.

To change a skill's description, set up model access for the
[skill routing eval](../../evals/skill-routing/README.md#model-access) in `.env`. Its receipt must
be current before a PR merges.

On Windows, clone with Git's long-path support enabled. The committed dependency sources under
`.repos/` can otherwise make checkout fail with `Filename too long`:

```powershell
git clone -c core.longpaths=true https://github.com/toolspell/toolspell.git
```

This saves the setting in the new clone before checkout, without changing your global Git settings.

`.repos/` holds the source of key dependencies at their installed version (today Effect). After
bumping one, run `vp run sync:repos` and commit the refreshed source with the bump. Reference apps
(today T3 Code) are configured in [`scripts/sync-repos.ts`](../../scripts/sync-repos.ts), fetched
into the gitignored `.reference-apps/` with `vp run sync:repos --app <id>`, and each has a
`reference-<id>` skill. Adding one means an entry there and a skill.

In a T3 Code worktree, `t3.json` runs `scripts/setup-worktree.ts` in the background on creation. It
writes `.toolspell/setup-running` with its PID and ends with `.toolspell/setup-done` or
`.toolspell/setup-failed` (with the error tail). It also links the main checkout's `.env`. While
setup runs, do not run `vp i` yourself. In a worktree made by hand, run
`node scripts/setup-worktree.ts`; it finds the main checkout through git and refuses to start while
another setup runs in that worktree.

## Choosing a dev process

| Command              | Starts                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `vp run dev`         | Server and web. Vite proxies `/api`, `/oauth`, `/ws`, `/health`, and `/.well-known/toolspell` to the server. |
| `vp run dev:server`  | The server only, restarted when server or package sources change.                                            |
| `vp run dev:web`     | Vite only, against the checkout's running server (or its default port).                                      |
| `vp run dev:desktop` | Vite and the Electron shell, which starts its own server on the dev port.                                    |

Web changes reload in place. Server changes restart the server, which fails jobs that were running
(restart recovery). Desktop main-process and preload changes rebuild and restart Electron, which
restarts its server. The desktop app's dev profile and its logs (`logs/desktop.log` for the app,
`logs/server.log` for its server's output) live in `.toolspell/desktop`.

`dev:desktop` and the desktop tests first install Electron's binary once, under a lock, from a
checksummed download. If that download fails, for example behind a proxy, fix the network and run
`vp run --filter @toolspell/desktop ensure:electron` alone.

## State and ports

[`scripts/dev-runner.ts`](../../scripts/dev-runner.ts) prints one line with everything it chose:

```text
[dev-runner] mode=dev serverPort=25780 webPort=29780 homeDir=/path/to/checkout/.toolspell
```

- Dev state always lives in the checkout's gitignored `.toolspell`, so dev never touches the live
  `~/.toolspell`. `--home-dir <dir>` picks another directory. The server CLI follows the same
  rule: run from a checkout (`node apps/server/src/bin.ts`, or a local build in
  `apps/server/dist`), its default home is the checkout's `.toolspell`; an installed or packaged
  server defaults to `~/.toolspell`. An explicit `--home-dir` or `TOOLSPELL_HOME` always wins.
- Until the first release, schema and stored formats change in place, without a migration
  ([Architecture](../internals/overview.md#durable-intent-and-side-effects)), so a dev home from
  before such a change fails its snapshots, or silently skips old events and effects. Stop its server and move
  `userdata/state.sqlite`, `-wal` and `-shm` out of the home, then pair again. Leave
  `server.lock.sqlite`, `dev-runner.sqlite`, `dev-runner-owner.txt` and `secrets` in place.
- One dev runner owns a home at a time: `dev`, `dev:server` and `dev:desktop` lock
  `userdata/dev-runner.sqlite` before they print the line above, and a second one exits without
  starting anything, naming the owner's PID, mode and ports. Stop it, or pass `--home-dir` for a
  separate home. `dev:web` takes no lock, since it joins the server that holds it. On macOS and
  Linux, stopping the runner signals its whole process group and kills what still runs 1.5
  seconds later.
- On Linux the runner stops its servers and exits non-zero once their process tree holds more RAM
  plus swap than its memory limit, checked every 30 seconds. The limit defaults to half of RAM, at
  most 16 GiB; `--memory-limit-gb <n>` or `TOOLSPELL_DEV_MEMORY_LIMIT_GB` sets it, and `0` turns
  it off.
- Ports derive from the checkout path, so each worktree keeps the same ports across restarts and
  parallel worktrees do not collide. A busy port shifts the ports that mode binds to the next free
  set, so read the real ones from the line above. `dev:web` binds only Vite and proxies to the
  server recorded in its home's `userdata/server-runtime.json`. It never shifts: `dev:server`
  advertises the default web port in its links, so a busy one fails `dev:web` and names the
  holder. `TOOLSPELL_PORT_OFFSET` sets an
  exact offset; `TOOLSPELL_DEV_INSTANCE` hashes a name instead of the path.
- `--host <host>` exposes Vite on another interface so other devices can open dev; the server
  stays on loopback, because browsers only talk to Vite, which proxies to the server. Leave web
  origins unset.
- `dev:desktop` adds a third port, `cdpPort`: Electron serves the Chrome DevTools Protocol on
  `127.0.0.1` there, so agents can drive and screenshot the window with Playwright. Only the dev
  supervisor turns it on; packaged builds never listen.
- In `dev:desktop` the window loads `toolspell-dev://app`, which the app forwards to Vite once Vite
  proves itself with the runner's `TOOLSPELL_DEV_WEB_SECRET`, and gets its server's address and
  token from the bridge. The app names Vite's address (`TOOLSPELL_WEB_URL`) to its server as the
  web origin for printed links. No server origin goes into the bundle. Vite hands its HMR client
  its own address only while it listens on `127.0.0.1` alone; with `--host`, HMR in the desktop
  window stops working, so browsers on other devices keep theirs.
- `--audit-env` preloads [`scripts/env-audit.ts`](../../scripts/env-audit.ts) into every Node
  process the mode starts, Electron included. It logs `[env-audit]` lines naming each env var a
  file or dependency reads, once each, never values. Effect's `ConfigProvider` copies the whole
  environment once, so `Config` reads show as `effect copied the environment`.
- `vp run profile:startup [mode] [flags]` runs a mode (`dev` unless one is named, such as
  `dev:desktop`) with [`scripts/profile-startup.mjs`](../../scripts/profile-startup.mjs) preloaded
  the same way. For its first 20 seconds each process records a CPU profile and a module load
  timeline (Chrome trace format) in `.toolspell/startup-profiles/<time>/`.
- The dev servers do not get secret-shaped env vars that no Toolspell config declares, such as an
  agent's or a cloud CLI's token. The runner names the ones it withheld, never their values.
  `--keep-secret-env` passes them on, for a dev server that really needs one.

## Desktop in the background

Agents share the maintainer's screen, so `vp run dev:desktop` starts the desktop app in the
background unless a person launched it: background when stdin is not a terminal or an agent marker
is set (`AI_AGENT`, `CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_SANDBOX`, or `T3CODE_THREAD_ID`, which
T3 Code's terminal panel sets too), foreground otherwise. `--background` and `--foreground`
override that, as does `TOOLSPELL_DESKTOP_MODE=background|foreground`. Agents pass `--background`
explicitly. The `[dev-electron] Launch mode:` line says which mode applies and why, and restarts
keep it.

In the background the window is never shown and never takes focus, yet it keeps rendering for CDP.
Dialogs, context menus, and external links go to the log instead. On macOS the app has no Dock icon
and cannot be activated: the dev supervisor runs a copy of Electron.app marked `LSBackgroundOnly`,
cached in `apps/desktop/node_modules/.cache/background-electron`, because the stock app registers
as a regular app before any of our code runs.

## Pairing in dev

The server prints a one-time admin link at every start. It works once and expires after 10
minutes. For a fresh one, while the dev server runs:

```bash
node apps/server/src/bin.ts pair --admin
```

Without `--admin` the link grants `read` and `operate` only. While running, the server keeps
`userdata/server-runtime.json` in its home with its PID, its origin, and the web origin browsers
open (Vite's in dev), and removes it on exit. `pair` reads that file, so the link points at the
running server; it refuses when no live server uses the home, and never opens a home's database
without one. Pass the server's `--home-dir` if it uses another home.

## Checks

| Command                | Runs                                                                      |
| ---------------------- | ------------------------------------------------------------------------- |
| `vp run check:changed` | Checks and tests for what a change affects (see below). Run before push.  |
| `vp test run <files>`  | The given test files, each with its package's config, from the root.      |
| `vp run test:cached`   | Each test file as a `vp` task cached on the files it reads.               |
| `vp run typecheck`     | `effect-tsgo` per package, cached, then the root config files.            |
| `vp run knip`          | Unused files, exports, and dependencies.                                  |
| `vp run check:pinned`  | Exact versions in every `package.json`, the catalog, and overrides.       |
| `vp run check:naming`  | The naming rules in `docs/internals/naming.md`, on every tracked file.    |
| `vp run check:secrets` | gitleaks over the whole history; `--staged` is what the commit hook runs. |
| `vp run ready`         | Format, lint, knip, every typecheck and test.                             |

`ready` is less than CI: CI also runs the naming, pinned, secrets and workflow checks, builds the
apps, and checks the built web boot and the desktop preload. `vp run ci:local` runs CI itself.

A secret that `check:secrets` finds in CI is already public: rotate it first, then clean up. CI logs
show only the count; run `vp run check:secrets` locally to see where it is (values redacted).

## CI

`vp run ci:local` runs `.github/workflows/ci.yml` with [act](https://github.com/nektos/act) in
Docker before you push; pass `-- -j <job>` for one job. It runs no other workflow and gives act no
GitHub token (act would borrow your `gh` login) and none of the checkout's `.env`, `.secrets` or
`.vars`. act copies the
checkout into its containers; from a worktree it sends a temporary clone with your uncommitted
changes. act and actionlint are pinned release binaries that `scripts/lib/tools.ts` downloads and
verifies on first use; `check:changed` runs actionlint when a workflow changes. A green act run is
evidence, not proof: images and caching differ from GitHub's runners.

### Another Docker engine

The run uses the active Docker context in that engine's architecture. `--context <name>` picks
another engine, for example an amd64 machine reached over SSH:

```sh
docker context create build-box --docker "host=ssh://user@build-box"
vp run ci:local --context build-box -- -j lint
```

- **Linux containers** (a Linux host, or Docker in WSL2 on Windows): the same `ubuntu-24.04` image
  runs in that engine's architecture. act's cache server stays off for another context, so caches
  start cold.
- **Windows containers**: every job runs on `ubuntu-24.04`, a Linux image, so such an engine cannot
  run them. act's Windows support is experimental; a future Windows job will likely need a GitHub
  Windows runner.
- The engine runs the branch's workflow with whatever that host can reach. Never run it on an
  unreviewed outside branch.

Web browser tests (`*.browser.test.tsx`) run in Playwright's headless Chromium. Install it once
with `vp exec playwright install chromium` from `apps/web`; CI caches it per Playwright version.

The web test script also runs the render scenarios in
[`apps/web/test/renderScenarios.renders.tsx`](../../apps/web/test/renderScenarios.renders.tsx), which
assert render budgets such as "a job's progress renders only its own row". A failing budget means a
change re-renders more than before: fix the render, or update the budget when the new count is the
intended one.

Two more checks drive that Chromium and are not part of `check:changed` or `ready`:

- **Built boot.** `vp run build && vp run --filter @toolspell/web verify:boot` loads `apps/web/dist`
  with no server behind it. It passes when the app renders "Cannot reach the Toolspell server" and
  fails on the boot error screen, an uncaught exception, or a page stuck on the static boot shell.
  CI runs it after the build when the web package is affected.
- **Render counts.** `vp run report:renders` runs the render scenarios three times and prints
  React commits and component renders per scenario, failing if runs differ.
  To compare a branch with `main`, run `vp run report:renders --out <file>` in both checkouts (a
  `git worktree add ../main-check main` works), then
  `node scripts/render-metrics.ts compare <main.json> <branch.json>` for a markdown table.

**Server metrics.** `vp run report:server run` starts servers on temp homes, drives them over
the WebSocket RPC like a client with the fake runner, and records CPU, wakeups, RSS, heap,
event-loop delay and job latency: at rest, per idle workspace, per attached client and on
reconnect, for jobs back to back, and for many workspaces running jobs at once. `--soak <minutes>`
measures heap and RSS slopes under churn, to spot leaks. It runs alone; to add it to scenarios,
name them, as in `run --soak 30 --only quiet,working`. `--quick` shortens every window. Timings
drift with machine load, so compare refs with `ab <main checkout> .` on one machine: it
alternates the checkouts round by round and gates on noise floors. Calibrate the floors per machine
with `ab . .`, then `noise <out dir> --out floors.json`, and pass `--floors floors.json`. `--help`
says which scenario answers what.

`check:changed` compares against the merge base with `main`, or a ref you pass, and counts
uncommitted and untracked files. On `main` the merge base is `HEAD`, so it checks only uncommitted
files and says so; pass a ref such as `HEAD~1` to check commits. It runs format and lint on the
changed files, knip, gitleaks over the branch's commits (the commit hook scans what you commit),
and typecheck and every test of the affected packages and their dependents, in one `vp test run`
from the root. A change to shared config runs every test. The agent-docs
check always runs: `AGENTS.md` and skill files stay under 300 lines, and no markdown contains an em
dash. It runs whole packages, not only the tests beside changed files.

It also fails on a title the branch's PR would get that the `PR title` check rejects: the open
PR's title when `gh` finds one, otherwise every commit subject on the branch, since
`gh pr create --fill` and `gh stack submit --auto` take a single commit's subject (and write a body
without a Surfaces section, so edit it in right after). With several
commits they take the branch name, so it reminds you to give the PR its title. The open PR's body
must have a `## Surfaces` section (the PR template has it) that says what you checked, or "none
needed"; the `PR title` check enforces it too, except for bot PRs. When the change grows
`scripts/agent-context-budget.json`, it says to open the PR with the `pr:agent-context-increase`
label (`gh pr create --label pr:agent-context-increase`), since the `Agent context budget` run
that opens with the PR is the one that counts; with an open PR that lacks the label it fails. It
ends with at most five `remember:` lines chosen by what changed (docs, agent instructions,
contracts, workflows and `.github/scripts`) and by an open PR, which the push takes
`pr:merge-ready` from; the first five by priority win, and no line means nothing to recall.

The pre-commit hook formats and lints staged files. The pre-push hook runs only that title and body check
(`node scripts/check-changed.ts --title-only`) when the push includes the checked-out branch, not
the full `check:changed`. The prepare-commit-msg hook adds a Codex
`Co-authored-by` trailer to new commits made in a Codex session (Codex has no attribution setting;
Claude Code adds its own). GitHub carries every branch commit's co-authors into the squash commit.

CI ([`ci.yml`](../../.github/workflows/ci.yml)) first decides which packages a change affects, then
runs lint, typecheck with build, and tests side by side. One required `Check` job rolls them up, so
skipped jobs for unaffected packages still count as passing.

Review bots: Macroscope reads [`.macroscope/`](../../.macroscope), CodeRabbit reads
[`.coderabbit.config.ts`](../../.coderabbit.config.ts), and Codex reads the `## Code Review Rules`
section of [AGENTS.md](../../AGENTS.md). All three point at the rules in `docs/internals` and
`SECURITY.md`; change a rule and the bot file that repeats it together.

Codex reviews each PR on its own when it opens and on every push, and every review counts against a
small usage limit. Collect review fixes into one push instead of pushing after each finding; once
Codex replies that the limit is reached, stop waiting for its review. `@codex review` asks again,
and text after it steers that one review (`@codex review for the reconnect race`); other
instructions, such as approving, are not supported. Codex never approves and sets no status; its
findings arrive as review threads. CodeRabbit approves once its major and critical findings are
resolved; minor ones do not block its approval, and an approval can carry a valid finding in its
review body.
Claude reviews only when asked: a PR comment starting with `@claude review`, from the account in the
repository variable `CLAUDE_ALLOWED_ACTOR`, runs
[`claude-review.yml`](../../.github/workflows/claude-review.yml), which sets a `Claude review`
status; text after the phrase narrows the focus. Fork PRs get no Claude review. A push during a
review leaves no verdict, so ask again.

## GitHub workflows

`main` accepts only squash-merged PRs that pass `Check`, `PR title`, `Agent context budget` and
`Merge ready`, and they land through the merge queue: the queue runs the checks again on the PR
combined with `main` and the PRs ahead of it. Every required check must therefore also run on
`merge_group`; a check that judges only the PR itself skips its job there, which counts as passing.
Every review thread must be resolved before merging.

Queue a PR with `gh pr merge <number>`, the `enqueuePullRequest` GraphQL mutation or GitHub's merge
box. Before the required checks pass, `gh pr merge` turns on auto-merge, which queues the PR once
they do; while the repository does not allow auto-merge, it fails with "Auto merge is not allowed
for this repository". Merging is the maintainer's, or the owner's of that PR (the thread that opened it
and was told to take it to merge). An agent that opens its own PR switches auto-merge on at once, so `pr:merge-ready` is the single act that
merges it; the [own-pr](../../.agents/skills/own-pr/SKILL.md) skill takes a PR from open to merge.
Dependabot and outside PRs never get auto-merge from an agent.

CodeRabbit reviews a PR when it opens and then only when asked, so a review loop ends after one
round unless someone asks again:

- After the push that fixes a round's findings, ask for the next round with a `@coderabbitai review`
  comment. It reviews only what changed since its last review. An owner following the
  [own-pr](../../.agents/skills/own-pr/SKILL.md) skill asks once, on the final head, and only when
  a fix push changed behavior or its verdict still requests changes.
- Answer each finding in its own thread: fixed in `<sha>`, declined with the reason, or moved to
  `#<issue>`. A summary comment does not replace the thread replies. When CodeRabbit groups several
  findings in one thread, answer each finding by its title in that one thread.
- Close an answered thread that stays open (a decline, a move, or a fix CodeRabbit did not pick
  up) with `@coderabbitai resolve` alone as a reply in that thread. Never post it as a top-level PR
  comment: there it resolves every CodeRabbit thread, answered or not.

A PR need not be up to date with `main` to merge; update it when it
conflicts or when `main` changed what it depends on. Update a Dependabot PR with a `@dependabot rebase` comment, not
"Update branch": Dependabot stops rebasing a PR once someone else pushed to it. Every workflow that
runs on PRs must also work for
[stacked pull requests](https://docs.github.com/en/pull-requests/get-started/about-stacked-prs):

- A `pull_request` workflow runs for every layer of a stack, as if the layer targeted `main`.
- A layer's base is the branch below it, not `main`. Compare with the merge commit's first parent
  (`HEAD^1`) or `pull_request.base.sha`, never a freshly fetched `main`, so each layer is judged on
  its own change.
- `github.event.pull_request.stack` exists only for stacked PRs; guard it with `!= null`.
- Merging a stack through the API needs the asynchronous merge endpoint.
- Stacks cannot span forks, so only people with write access stack.

A `pr:fast-lane` PR may jump to the front of the merge queue: through GitHub's merge box, or the
`enqueuePullRequest` GraphQL mutation with `jump: true` (`gh pr merge` cannot). A jump restarts the
checks of every queued PR, so keep it rare.

### Merge ready

Green checks and resolved threads do not show that anyone read the reviews: a bot may still be
running, and CodeRabbit approves with valid findings in its review body. The `pr:merge-ready` label
says someone did; [`merge-ready.yml`](../../.github/workflows/merge-ready.yml) turns it into the
`Merge ready` status. The agent that answered the reviews adds the label, unless its task leaves
that to the maintainer, once all of these hold (with auto-merge on, adding it is the whole merge;
otherwise its owner also enqueues the PR):

- Every review of the head commit has arrived, Codex's included, unless Codex replied that its
  usage limit is reached.
- You read every review, its body and summary comments included, not only the threads.
- Each finding is fixed, declined with a reason, or moved to an issue, answered in its own thread.

The workflow removes the label and says why in the status while CodeRabbit's check still runs, a
reviewer's latest verdict requests changes, a thread is unresolved, a bot posted a review (not a
thread reply) after the label, or the PR carries `pr:triage:needed`. Resolving a thread triggers
nothing, so add the label again. Every push removes it too, an update from `main` and a rebased
stack layer included; add it only once `Merge ready` shows pending for the new head. A queued PR
that loses its label stays in the queue, so take it out again.

CodeRabbit's "changes requested" outlives the fix until it reviews again: answer the findings and
ask for the next round as above, and it approves once nothing blocking is left. Only the maintainer
dismisses a review or posts `@coderabbitai approve`, which approves without checking the findings.

Dependabot PRs carry `pr:triage:needed`, because a dependency update can reach far. The maintainer
removes it after looking at the update. A labelled fork PR is not checked again on a new review,
because that event's token cannot write there.

### Labels

[`.github/labels.json`](../../.github/labels.json) defines every label and what it means. Issue
fields (Priority, Effort, Watch out, Value) are defined only in the organization settings, under
Planning, Issue fields; `quick-win.cjs` reads Effort and Watch out by name. To change a label:

1. Edit `.github/labels.json` in a PR. Rename with a `from` key naming the old label, never a
   delete plus an add: the sync then renames it, so it stays on existing issues and PRs. If the new
   name already exists, the sync deletes the old label instead, which removes it from every issue
   and PR that still carries it.
2. Update every place that uses the name in the same PR. The label test in
   `scripts/github-scripts.test.ts` fails otherwise.
3. Never create, rename or delete a label with `gh label`, the API or the GitHub UI, and never run
   the sync by hand from a branch. The change reaches GitHub only when the PR merges to `main`,
   where `labels.yml` runs by itself.

Only issues labelled `issue:needs-more-info` can go stale and close ([`stale.yml`](../../.github/workflows/stale.yml)
`only-issue-labels`). Any issue without that label never closes by itself, whoever filed it; the
`issue:triage:accepted`, `issue:triage:keep-open` and `issue:triage:snoozed` labels exempt even a
labelled one.

An issue's status is not a label: set it with `vp run issue:status <number> "<status>"`. GitHub
moves an issue to "In review" by itself when a PR that closes it opens, so set only "In progress".

## Production build

`vp run build` builds every app. The server build depends on the web build and copies it to
`apps/server/dist/client`, so `vp run start` serves the full app from one origin. Desktop packaging
is not set up yet.
