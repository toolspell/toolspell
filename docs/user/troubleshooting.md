# Troubleshooting

## Messages in the app

| You see                                                       | What it means and what to do                                                                                                                                                  |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Reconnecting…**                                             | The connection to the server dropped. Toolspell reconnects on its own and keeps showing what it had until fresh data arrives.                                                 |
| **Cannot reach the Toolspell server**                         | The server is not running or not reachable from this device. Start it; the page keeps trying, and **Try again** tries at once.                                                |
| **Upgrading the database (2 of 5)** or **Upgrading database** | The first start after an update brings your data up to date. Large databases can take minutes. Let it finish; if it stops anyway, the next start continues where it left off. |
| **The server is slow to answer**                              | A request has waited more than 15 seconds. The warning goes away once the server answers. If it stays, run `toolspell doctor` on the server's machine.                        |
| **This app is version …, the server …**                       | The server is older than this app, so newer features may fail. Update the server. **Dismiss** hides the notice until either version changes.                                  |
| **This app is out of date**                                   | The server was updated and this page no longer matches it. Reload the page.                                                                                                   |
| **Pair this browser**                                         | This browser is not signed in, or its access ended. See [Pairing and access](./pairing-and-access.md).                                                                        |
| **Open Toolspell from the desktop app**                       | This server belongs to a desktop app and only takes that app. To use a browser, [run the server](./install.md#server-and-browser) instead.                                    |
| **The server could not start this job.**                      | The server tried several times and gave up. See [Jobs that could not start](#jobs-that-could-not-start).                                                                      |
| **Something went wrong** or **Toolspell could not start**     | The page failed. Try again or reload. If it keeps happening, choose **Copy error report** and paste the report into a bug report.                                             |

The error report holds the app's version, the page you were on, and the error. It leaves out
server addresses and pairing links. Read it before you share it.

## The desktop app does not start

If the app's server cannot start, starts slowly, or keeps stopping, a window titled **Toolspell
could not start** or **Toolspell's server keeps stopping** shows the end of the server's log, while
the app keeps trying or waiting in the background. It closes once the server runs again. **Copy details** copies the
message and the log for a bug report.

The full logs are in `~/Library/Logs/Toolspell` on macOS, `%APPDATA%\Toolspell\logs` on Windows,
and `~/.config/Toolspell/logs` on Linux: `server.log` for the server, `desktop.log` for the app.

If the app says **This Toolspell data is in use**, a Toolspell server you started yourself uses
the same data. Stop it, or start it with another `--home-dir`, then open the app again.

## Check a server

From the server's machine. Add `--home-dir <dir>` when the server keeps its data somewhere else.

- `toolspell status` says whether a server runs, with its version, address, and where it writes its
  trace file. `--json` prints the same for scripts.
- `toolspell doctor` checks the server and its database, and counts work that failed every attempt
  (see [below](#jobs-that-could-not-start)). It can reclaim unused disk space: `--dry-run` shows
  what it would do, `--fix` does it, and in a terminal it asks. The repair needs the server
  stopped.

## Jobs that could not start

When starting a job keeps failing, the server tries 5 times, then gives up and the job fails with
**The server could not start this job.** Start a new job with the same input once the cause is
fixed. `toolspell outbox list` shows what failed, with its last error.

## A damaged database

A server whose database is damaged stops at startup with an error that names the file. Your data
is `state.sqlite` in the `userdata` folder of the server's data directory (`~/.toolspell` unless
you chose another), next to `state.sqlite-wal` and `state.sqlite-shm`. To recover:

1. Stop the server, or quit the desktop app.
2. Move all three files out of `userdata`, keeping them in case the data matters, or put back a copy
   of all three taken while no server ran.
3. Start again. Without a database, the server starts with an empty one. Every browser and
   device pairs again; the desktop app signs itself in.
