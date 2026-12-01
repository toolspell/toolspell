// Adapted from T3 Code (MIT): apps/desktop/src/ipc/DesktopIpcHandlers.ts.
import * as Effect from "effect/Effect";

import * as DesktopIpc from "./DesktopIpc.ts";
import {
  getBearerToken,
  getDatabaseMigrationProgress,
  getLocalBackend,
  openExternal,
  setTheme,
} from "./methods/window.ts";

export const installDesktopIpcHandlers = Effect.fn("DesktopIpc.installHandlers")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* ipc.handle(setTheme);
  yield* ipc.handle(openExternal);
  yield* ipc.handleSync(getLocalBackend);
  yield* ipc.handle(getBearerToken);
  yield* ipc.handle(getDatabaseMigrationProgress);
});
