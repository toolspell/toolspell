# Run Toolspell

Toolspell runs as a server on your machine. You use it from the desktop app, or from a browser on
the same machine or another device.

There is no release yet, so neither the app nor the `toolspell` command can be downloaded. Until
then, build it from source as [First checkout](../operations/development.md#first-checkout)
describes: `vp run dev` starts the server and the web app, `vp run dev:desktop` the desktop app.
In a checkout, `node apps/server/src/bin.ts` stands in for the `toolspell` command, and keeps its
data in the checkout's `.toolspell` instead of `~/.toolspell`.

## Desktop

Open the Toolspell app. It starts its own server and signs itself in; there is nothing to set up.
Only one copy of the app runs at a time. On macOS, closing the window keeps Toolspell running; click
its Dock icon to open it again, and quit it from the menu to stop the server.

The app's server only takes the app itself. To use Toolspell from a browser or another device,
run the server instead, as below, after quitting the app. If the app does not start, see
[Troubleshooting](./troubleshooting.md#the-desktop-app-does-not-start).

## Server and browser

Run the server from a terminal:

```bash
toolspell
```

It prints a `pairingUrl:` link. Open it in your browser to sign in; the link works once and
expires after 10 minutes. The server keeps its data in `~/.toolspell`.

Useful flags:

- `--port <port>` picks the port (default 3883).
- `--host <address>` makes the server reachable from other devices, for example on your local
  network or tailnet. The default only accepts connections from this machine.
- `--home-dir <dir>` keeps the data somewhere else.

Only one server can use a data directory at a time. Stop the desktop app before running the server
on the same data, or give one of them another `--home-dir`.

To use Toolspell from another device, see [Pairing and access](./pairing-and-access.md).
