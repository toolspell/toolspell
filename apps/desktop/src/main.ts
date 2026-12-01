// Adapted from T3 Code (MIT): apps/desktop/src/main.ts.
import { ignoreStdioErrors } from "./app/stdioErrors.ts";

ignoreStdioErrors([process.stdout, process.stderr]);

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeTty from "node:tty";
import * as Net from "@toolspell/shared/Net";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Runtime from "effect/Runtime";

import * as DesktopApp from "./app/DesktopApp.ts";
import * as DesktopAppIdentity from "./app/DesktopAppIdentity.ts";
import * as DesktopConfig from "./app/DesktopConfig.ts";
import * as DesktopEnvironment from "./app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "./app/DesktopLifecycle.ts";
import * as DesktopObservability from "./app/DesktopObservability.ts";
import * as DesktopPreReadyFileSystem from "./app/DesktopPreReadyFileSystem.ts";
import * as DesktopPreReadyPlatform from "./app/DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./app/DesktopShutdown.ts";
import * as DesktopStartupFailure from "./app/DesktopStartupFailure.ts";
import * as DesktopState from "./app/DesktopState.ts";
import * as DesktopUncaughtErrors from "./app/DesktopUncaughtErrors.ts";
import * as DesktopBackendManager from "./backend/DesktopBackendManager.ts";
import * as DesktopLocalEnvironmentAuth from "./backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "./electron/ElectronApp.ts";
import * as ElectronDialog from "./electron/ElectronDialog.ts";
import * as ElectronIpcMain from "./electron/ElectronIpcMain.ts";
import * as ElectronMenu from "./electron/ElectronMenu.ts";
import * as ElectronProtocol from "./electron/ElectronProtocol.ts";
import * as ElectronSession from "./electron/ElectronSession.ts";
import * as ElectronShell from "./electron/ElectronShell.ts";
import * as ElectronTheme from "./electron/ElectronTheme.ts";
import * as ElectronWindow from "./electron/ElectronWindow.ts";
import * as DesktopIpc from "./ipc/DesktopIpc.ts";
import * as DesktopAppSettings from "./settings/DesktopAppSettings.ts";
import * as DesktopApplicationMenu from "./window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "./window/DesktopWindow.ts";

const stdinIsTerminal = NodeTty.isatty(0);

const layerPlatform = Layer.mergeAll(
  NodeServices.layer,
  Net.layer,
  FetchHttpClient.layer,
  SecureRandom.layerWebCrypto,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
);

const layerElectron = Layer.mergeAll(
  ElectronApp.layer,
  ElectronDialog.layer,
  ElectronIpcMain.layer,
  ElectronMenu.layer,
  ElectronProtocol.layer,
  ElectronSession.layer,
  ElectronShell.layer,
  ElectronTheme.layer,
  ElectronWindow.layer,
);

// The checkout's `.env` is read before Electron is ready, so through the synchronous file system.
const layerDesktopEnvironment = Layer.unwrap(
  Effect.gen(function* () {
    const metadata = yield* (yield* ElectronApp.ElectronApp).metadata;
    return DesktopEnvironment.layer({
      ...metadata,
      dirname: import.meta.dirname,
      stdinIsTerminal,
    }).pipe(
      Layer.provide(DesktopConfig.layer(metadata)),
      Layer.provide(DesktopPreReadyFileSystem.layer),
    );
  }),
);

const layerDesktopWindow = DesktopLifecycle.layer.pipe(
  Layer.provideMerge(DesktopWindow.layer),
  Layer.provideMerge(DesktopAppSettings.layer),
);

// Everything up to the identity is synchronous and runs before Electron's ready event. Shutdown
// is built next, so it releases last and marks the quit complete only once the logs are written.
const layerDesktopRuntime = Layer.mergeAll(
  DesktopLocalEnvironmentAuth.layer.pipe(Layer.provideMerge(DesktopBackendManager.layer)),
  DesktopApplicationMenu.layer,
  DesktopIpc.layer,
  layerDesktopWindow,
).pipe(
  Layer.provideMerge(DesktopObservability.layer),
  Layer.provideMerge(DesktopState.layer),
  Layer.provideMerge(DesktopShutdown.layer),
  Layer.provideMerge(DesktopAppIdentity.layer),
  Layer.provideMerge(DesktopPreReadyPlatform.layer),
  Layer.provideMerge(DesktopUncaughtErrors.layer),
  Layer.provideMerge(layerDesktopEnvironment),
  Layer.provideMerge(layerElectron),
  Layer.provideMerge(layerPlatform),
);

// Before the log exists, a failure to build the services only reaches a person through this.
const main = Effect.gen(function* () {
  const services = yield* Layer.build(layerDesktopRuntime).pipe(
    Effect.catchCause((cause) =>
      DesktopStartupFailure.reportBeforeLog(cause, stdinIsTerminal).pipe(
        Effect.andThen(Effect.failCause(cause)),
      ),
    ),
  );
  yield* DesktopApp.program.pipe(Effect.provide(services));
}).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(ElectronApp.layer, ElectronDialog.layer)));

// NodeRuntime.runMain would interrupt the program on SIGINT and SIGTERM; the lifecycle owns them
// and quits gracefully instead. A clean end leaves the exit to Electron's quit.
const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  fiber.addObserver((exit) =>
    teardown(exit, (code) => {
      if (code !== 0) process.exit(code);
    }),
  );
});

if (process.argv.includes("--version")) ElectronApp.exitWithVersion();
else runMain(main);
