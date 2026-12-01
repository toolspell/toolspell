import { RegistryContext } from "@effect/atom-react";
import { RouterProvider } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { showBootError } from "./bootError.ts";
import { atoms, errorMessage, pairingErrorAtom, preferences } from "./client.ts";
import { desktopBridge } from "./env.ts";
import { reloadOnceForChunkLoadError } from "./lib/chunkReloadGuard.ts";
import { createAppRouter } from "./router.ts";
import { syncTheme } from "./theme.ts";
import "./styles.css";

const registry = AtomRegistry.make();

// A pairing link carries its token in the URL fragment, which browsers never send to
// a server, so it stays out of logs. It is exchanged once, before the first render,
// and removed from history so a reload or a shared screenshot cannot reuse it. The desktop
// app signs itself in and never pairs.
const consumePairingToken = async () => {
  if (desktopBridge() !== undefined) return;
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  if (token === null) return;
  window.history.replaceState(null, "", "/");
  registry.set(atoms.pairAtom, token);
  const paired = await Effect.runPromiseExit(
    AtomRegistry.getResult(registry, atoms.pairAtom, { suspendOnWaiting: true }),
  );
  if (Exit.isFailure(paired))
    registry.set(pairingErrorAtom, errorMessage(Cause.squash(paired.cause)));
};

syncTheme(registry, preferences.themeAtom);

const router = createAppRouter();

// Vite raises this when a lazy chunk fails to load, such as after a deploy replaced it.
window.addEventListener("vite:preloadError", (event) => {
  if (reloadOnceForChunkLoadError()) event.preventDefault();
});

const startup = async () => {
  await consumePairingToken();

  // React unmounts the whole tree on an error no boundary catches; show why instead of a blank page.
  createRoot(document.getElementById("root")!, { onUncaughtError: showBootError }).render(
    <StrictMode>
      <RegistryContext.Provider value={registry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>
    </StrictMode>,
  );
};

startup().catch(showBootError);
