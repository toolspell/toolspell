// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopPreReadyPlatform.ts.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const configure = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  // Before Electron finishes launching: no Dock icon or menu bar, and macOS refuses to activate it.
  if (environment.background && environment.platform === "darwin") {
    yield* electronApp.setActivationPolicy("prohibited");
  }
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

/** Platform switches and scheme privileges Electron reads only before it is ready. */
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effectDiscard(configure),
);
