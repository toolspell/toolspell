// Adapted from T3 Code (MIT): apps/web/src/appInit.tsx (startAppServices).
import { runAtomCommand, squashAtomCommandFailure } from "@toolspell/client-runtime/state/command";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { atoms, errorMessage, preferences } from "./client.ts";
import { startSlowRequestToasts } from "./components/SlowRequestToasts.ts";
import { startDocumentTitle } from "./documentTitle.ts";
import { pairingErrorAtom, startPairingErrorReset } from "./pairingError.ts";
import { desktopBridge } from "./env.ts";
import { clientTracingAtom } from "./observability/clientTracing.ts";
import { createAppRouter } from "./router.ts";
import { syncTheme } from "./theme.ts";

/**
 * A pairing link carries its token in the URL fragment, which browsers never send to a server, so
 * it stays out of logs. It leaves the address before the router reads it, so a reload or a shared
 * screenshot cannot reuse it. The desktop app signs itself in and never pairs.
 */
const takePairingToken = (): string | null => {
  if (desktopBridge() !== undefined) return null;
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  if (token !== null) window.history.replaceState(null, "", "/");
  return token;
};

/**
 * Starts every app-lifetime service once, before the first render. They run for the life of the
 * page, so their disposers are dropped here. `ready` settles once the first render may start: a
 * pairing link is exchanged first, so the app opens paired.
 */
export function startAppServices() {
  const pairingToken = takePairingToken();
  const registry = AtomRegistry.make();
  const router = createAppRouter();

  syncTheme(registry, preferences.themeAtom);
  startDocumentTitle(router, registry);
  startSlowRequestToasts(registry);

  const paired =
    pairingToken === null
      ? Promise.resolve()
      : runAtomCommand(registry, atoms.pair, pairingToken).then((result) => {
          if (AsyncResult.isFailure(result)) {
            registry.set(pairingErrorAtom, errorMessage(squashAtomCommandFailure(result)));
          }
        });
  // Tracing and the error reset read the access state, which connects; connecting first would
  // check the session before the pairing link's exists.
  const ready = paired.then(() => {
    startPairingErrorReset(registry, atoms.accessAtom);
    registry.mount(clientTracingAtom);
  });
  return { router, registry, ready };
}
