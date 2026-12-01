---
name: test-toolspell-app
description: Test Toolspell's web and desktop UI through T3 Code's built-in Browser panel against isolated development state. Use for browser verification, browser pairing recovery, and test fixtures.
---

# Test Toolspell web and desktop

Use the Browser panel of the T3 Code instance you run in. Follow the recovery steps below before
declaring it unavailable. Do not install or switch to another automation system.

## Start the app

Reuse this task's healthy dev server. Otherwise run `vp run dev` from the repository root and keep
its terminal session. It uses the checkout's ignored `.toolspell` state. Read the real ports and the
`pairingUrl:` line from its output. Never run against `~/.toolspell/userdata` and never add a
server URL to the web bundle.

Test with meaningful workspaces and jobs. Read
[references/sqlite-fixtures.md](references/sqlite-fixtures.md) only when inspecting or seeding
SQLite. Stop the test server before direct fixture writes.

A dev server that fails with SQL or decode errors after a schema change needs a dev home reset:
schemas change in place until the first release
([State and ports](../../../docs/operations/development.md#state-and-ports)).

## Inspect the server

Ask the running dev server instead of clicking through the UI. From the repository root:

```bash
node apps/server/src/bin.ts status --home-dir .toolspell
node apps/server/src/bin.ts outbox list --home-dir .toolspell
node apps/server/src/bin.ts trace summary --home-dir .toolspell --since 10m
node apps/server/src/bin.ts auth session list --home-dir .toolspell
```

To count sessions, query `auth_sessions` read-only
([references/sqlite-fixtures.md](references/sqlite-fixtures.md#inspect)). A CLI command that acts
through the running server (`auth session revoke`, `outbox retry`) signs in with its own
short-lived admin session, labeled `toolspell CLI`, and revokes it afterwards. That new revoked
row is not a client re-pairing.

## Drive jobs for free

The dev server uses the fake runner: a job reports four progress steps about 400 ms apart, then
echoes its input. An input containing `fail` fails at 60 percent.

To prove restart recovery, do not race a timer. Start a job and observe it running (a progress
step shows). Then interrupt the server you own while the job runs: touch a file under
`apps/server/src` (the watcher restarts it after a 200 ms debounce), or stop the dev server you
started by its tracked task and start it again. Once the server is back, verify the recovered
state: the job shows "The server stopped while this job was running."

This live proof stays timing-sensitive: a job that finishes before the restart lands shows
"succeeded" instead, so start a fresh job and retry. The deterministic proof is the test "a job left
running by a stopped server fails when the worker starts" in
[Orchestration.test.ts](../../../apps/server/src/core/Orchestration.test.ts).

## Use the Browser panel

Call `preview_status`. If no tab can be automated, call `preview_open` with the dev runner's web
port, including when status reports `available: false` or `tabId: null`. Status can report
unavailable simply because no tab exists yet; opening a tab needs no user action. Stop and explain
the blocker only if the tools are absent or `preview_open` fails.

Navigate to the complete pairing URL once with `preview_navigate`. The app exchanges the token
before the first render and removes it from the address bar. Then use `preview_snapshot` and the
interaction tools. If the token was used or expired (after 10 minutes), mint a fresh one:

```bash
node apps/server/src/bin.ts pair --admin
```

Keep using the same tab.

## Drive the desktop app

Run `vp run dev:desktop --background` from your own shell and keep it running. Always pass
`--background`: Codex and some other agents run commands in a terminal, which would otherwise count
as a person launching it. Check its output for `[dev-electron] Launch mode: background`; if it says
foreground, stop it and do not continue. In the background the window is never shown and never
takes focus, but it renders, and the app signs itself in. Dialogs, context menus, and external links
are written to the log (`.toolspell/desktop/logs/desktop.log` and the terminal) instead of
appearing.

Headed checks (window bounds, native dialogs, the Dock) need `--foreground` and the maintainer's
go-ahead, since they share the maintainer's screen. On macOS, with Accessibility permission for the
host, click native dialog buttons by name with System Events UI scripting, never by coordinates.

To prove the app restarts its server, kill only the child it spawned: the `pid` from the latest
`Starting the server.` line in `desktop.log`. Expect `The server exited; restarting.`, a new
`Starting the server.` line on the same port, and the window to stay signed in.

Drive the window with Playwright over the Chrome DevTools Protocol on `cdpPort` from the
`[dev-runner]` line (the `CDP for agents:` line repeats it). The window loads the app from
`toolspell-dev://app`, never from an http origin. Save a script outside the repository and run it
from `apps/web`, where Playwright is installed:

```js
// node /tmp/drive.mjs <cdpPort>, from apps/web
import { createRequire } from "node:module";
const { chromium } = createRequire(`${process.cwd()}/package.json`)("playwright");
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.argv[2]}`);
const page = browser
  .contexts()[0]
  .pages()
  .find((candidate) => candidate.url().startsWith("toolspell-dev://app/"));
const errors = []; // Console errors include CSP violations.
page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
page.on("pageerror", (error) => errors.push(error.message));
await page.getByRole("link", { name: "Settings" }).click();
await page.screenshot({ path: "/tmp/toolspell-settings.png" });
console.log(errors);
await browser.close(); // Disconnects; the app keeps running.
```

Do not call `page.bringToFront()` or anything else that raises a window. Save screenshots outside
the repository.

## Verify and retain

Exercise the affected flow and capture the state that proves it works. Keep the server, state, and
panel available while the user inspects or iterates. An assistant turn ending is not teardown. Stop
only processes you started, using retained terminal sessions or captured PIDs, and close tabs you
opened when you are done.

Keep pairing tokens and session cookies out of screenshots, commits, and replies.
