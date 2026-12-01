// Adapted from T3 Code (MIT): apps/web/src/bootstrap.ts.
import { showBootError } from "./bootError.ts";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard.ts";
// Loaded with the entry, so the boot error is styled even when the app's chunk fails.
import "./styles.css";

handleChunkLoadErrors();

// A failed import of the app, or a failed start, shows why instead of a blank page.
export const boot = import("./main.tsx")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
