# Pairing and access

Every browser or device signs in to a Toolspell server you
[started from a terminal](./install.md#server-and-browser) by opening a pairing link once. After
that it stays signed in for 30 days, unless you sign it out or revoke it sooner. Then it shows the
pairing screen, and a new link signs it in again.

## Pair another device

- From a paired device with the admin permission: open **Settings → Devices** and choose
  **Create pairing link**. Open the link on the new device.
- From the server's machine, while the server runs: run `toolspell pair`, with the same
  `--home-dir` if the server uses one. Add `--admin` to let the new device manage access too.

A link works once and expires after 10 minutes. A device can only hand out the permissions it has
itself.

The desktop app has no pairing links: its server only takes the app itself. To use Toolspell from
a browser or another device, quit the app and run the server instead.

## Permissions

| Permission | Allows                                                         |
| ---------- | -------------------------------------------------------------- |
| read       | Seeing workspaces and jobs as they change.                     |
| operate    | Creating and renaming workspaces, starting and canceling jobs. |
| admin      | Seeing paired devices, pairing new ones, and revoking them.    |

Links from **Settings → Devices** grant read and operate. The desktop app and the link the server
prints at startup grant all three. **Settings → Devices** appears only on devices with admin; every
browser can sign itself out.

## Sign out or revoke a device

- To sign out the browser you are using, open **Settings → This browser** and choose **Sign out**.
  The desktop app has no sign-out: it signs itself in to its own server.
- To revoke another device, open **Settings → Devices** on a device with admin, choose
  **Revoke** next to it, and confirm.
- From the server's machine: `toolspell auth session list` shows every signed-in device with its
  id, and `toolspell auth session revoke <id>` revokes one. Pass the server's `--home-dir` if it
  uses one.

Either way, the device is disconnected right away and shows the pairing screen. The desktop app
signs itself in again at once, as a new session.

An unused pairing link can be revoked too: `toolspell auth pairing list` shows them, and
`toolspell auth pairing revoke <id>` makes one stop working.

## If a link does not work

If the pairing screen says the link did not work, it was already used or has expired. Create a new
one as described above. Links contain a secret: share them only with the device you want to pair.
Other messages are explained in [Troubleshooting](./troubleshooting.md).
