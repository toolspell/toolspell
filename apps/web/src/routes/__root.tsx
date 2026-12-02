import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { createRootRoute, Link, Outlet } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";

import { ConfirmDialogHost } from "~/components/ConfirmDialogHost";
import { Button } from "~/components/ui/button";
import { Toaster } from "~/components/ui/toast";
import { VersionSkewNotice } from "~/components/VersionSkewNotice";
import { atoms } from "~/client";
import { pairingErrorAtom } from "~/pairingError";
import { databaseMigrationProgressAtom } from "~/connection/migrationProgress";
import { useDelayedStatus } from "~/hooks/useDelayedStatus";

export const Route = createRootRoute({ component: RootLayout });

function Centered({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center p-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">{children}</div>
    </div>
  );
}

// The hosts sit above every screen, so a toast or question survives a switch such as signing out.
function RootLayout() {
  return (
    <>
      <RootScreen />
      <Toaster />
      <ConfirmDialogHost />
    </>
  );
}

function RootScreen() {
  // A reconnect keeps the last answer, so it does not flash these screens.
  const access = useAtomValue(atoms.accessAtom);
  const retry = useAtomSet(atoms.retryAtom);
  const pairError = useAtomValue(pairingErrorAtom);

  if (access.status === "connecting") {
    return (
      <Centered>
        <ConnectingStatus />
      </Centered>
    );
  }
  if (access.status === "unreachable") {
    return (
      <Centered>
        <h1 className="text-lg font-semibold">Cannot reach the Toolspell server</h1>
        <Button variant="outline" onClick={() => retry()}>
          Try again
        </Button>
      </Centered>
    );
  }
  if (access.status === "incompatible") {
    return (
      <Centered>
        <h1 className="text-lg font-semibold">This app is out of date</h1>
        <p>The server was updated. Reload the page to get the matching version.</p>
        <Button variant="outline" onClick={() => retry()}>
          Try again
        </Button>
      </Centered>
    );
  }
  if (access.status === "unpaired" && !access.pairable) {
    return (
      <Centered>
        <h1 className="text-lg font-semibold">Open Toolspell from the desktop app</h1>
        <p className="text-muted-foreground">
          This server belongs to the desktop app that started it and does not take pairing links.
        </p>
        <Button variant="outline" onClick={() => retry()}>
          Try again
        </Button>
      </Centered>
    );
  }
  if (access.status === "unpaired") {
    return (
      <Centered>
        <h1 className="text-lg font-semibold">Pair this browser</h1>
        {pairError && <p className="text-destructive">{pairError}</p>}
        <p className="text-muted-foreground">
          Open a pairing link from a paired device with admin (Settings → Devices), or run{" "}
          <code className="rounded bg-muted px-1">toolspell pair</code> on the server.
        </p>
        <Button variant="outline" onClick={() => retry()}>
          Try again
        </Button>
      </Centered>
    );
  }
  return <AppShell />;
}

// Connecting is usually fast, so its text waits and never flashes. The desktop app's server may
// take long to start while it upgrades its database; that progress shows at once.
function ConnectingStatus() {
  const visible = useDelayedStatus(true);
  const migration = Option.getOrNull(
    AsyncResult.value(useAtomValue(databaseMigrationProgressAtom)),
  );
  if (migration !== null) {
    return (
      <p role="status">{`Upgrading the database (${migration.current} of ${migration.total})…`}</p>
    );
  }
  if (!visible) return null;
  return <p role="status">Connecting…</p>;
}

function AppShell() {
  const reconnecting = useDelayedStatus(useAtomValue(atoms.connectionAtom) === "reconnecting");
  return (
    <div className="mx-auto flex min-h-screen max-w-3xl flex-col gap-6 p-6">
      <header className="flex items-center gap-4">
        <Link to="/" className="font-semibold">
          Toolspell
        </Link>
        <nav className="flex gap-3 text-sm text-muted-foreground">
          <Link
            to="/"
            activeProps={{ className: "text-foreground" }}
            activeOptions={{ exact: true }}
          >
            Workspaces
          </Link>
          <Link to="/settings" activeProps={{ className: "text-foreground" }}>
            Settings
          </Link>
        </nav>
        {reconnecting && (
          <span role="status" className="ml-auto text-xs text-muted-foreground">
            Reconnecting…
          </span>
        )}
      </header>
      <VersionSkewNotice />
      <main>
        <Outlet />
      </main>
    </div>
  );
}
