// Adapted from T3 Code (MIT): apps/web/src/main.tsx.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { startAppServices } from "./appInit.ts";
import { AppRoot } from "./AppRoot.tsx";
import { showBootError } from "./bootError.ts";
import { chunkLoadState } from "./lib/chunkReloadGuard.ts";

const { router, registry, ready } = startAppServices();

/** Settles once the app rendered; `bootstrap.ts` shows why when it rejects. */
export const startup = Promise.all([ready, router.load()])
  .then(() => {
    // A failed route chunk resolves `router.load()`; its reload is already on the way.
    if (chunkLoadState.reloadScheduled) return;
    // React unmounts the whole tree on an error no boundary catches; show why instead of a blank page.
    createRoot(document.getElementById("root")!, { onUncaughtError: showBootError }).render(
      <StrictMode>
        <AppRoot router={router} registry={registry} />
      </StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
