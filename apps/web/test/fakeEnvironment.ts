// Adapted from T3 Code (MIT): apps/web/test/fakeEnvironment.ts.
import * as PlatformConnectionSource from "@toolspell/client-runtime/platform/source";
import type { FakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import type { DatabaseMigrationProgress } from "@toolspell/contracts";
import type { DesktopBridge } from "@toolspell/contracts/desktop";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";

import { desktopPrimaryTarget } from "~/connection/desktopPrimary";
import { appLayer, atomRuntime } from "~/lib/runtime";

/**
 * Runs the app's real atoms against `environment` for one rendered test:
 * `render(ui, { initialValues: connectTo(environment) })`. With a desktop bridge, the app reaches
 * it as the desktop app does, through the bridge.
 */
export const connectTo = (environment: FakeEnvironment, desktop?: DesktopBridge) => [
  Atom.initialValue(
    atomRuntime.layer,
    appLayer(
      desktop === undefined
        ? environment.layer
        : Layer.merge(
            environment.layer,
            PlatformConnectionSource.layer({ primary: desktopPrimaryTarget(desktop) }),
          ),
    ),
  ),
];

/**
 * The desktop app's bridge over `environment`, installed as `window.toolspellDesktop` until
 * disposed: `using desktop = installDesktopBridge(environment)`. Its server is not ready, and
 * hands out no address or token, until `ready()`. `webBaseUrl` is where browsers open the app.
 */
export const installDesktopBridge = (
  environment: FakeEnvironment,
  options: { readonly webBaseUrl?: string } = {},
) => {
  let migration: DatabaseMigrationProgress | null = null;
  let backendReady = false;
  let start = () => {};
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  let token: string | undefined;
  const bridge: DesktopBridge = {
    platform: "darwin",
    appVersion: "0.0.0-test",
    openExternal: async () => {},
    setTheme: async () => {},
    getLocalBackend: () =>
      backendReady
        ? {
            httpBaseUrl: environment.target.httpBaseUrl,
            wsBaseUrl: environment.target.wsBaseUrl,
            ...options,
          }
        : null,
    getBearerToken: async (refused) => {
      await started;
      if (token === undefined || refused === token) token = environment.issueBearerToken();
      return token;
    },
    getDatabaseMigrationProgress: async () => migration,
  };
  Object.defineProperty(window, "toolspellDesktop", { value: bridge, configurable: true });
  return {
    bridge,
    /** The starting server upgrades its database, at this step. */
    upgrade: (progress: DatabaseMigrationProgress) => {
      migration = progress;
    },
    ready: () => {
      migration = null;
      backendReady = true;
      start();
    },
    /** The server exited and is starting again; the open connection has not noticed yet. */
    restarting: () => {
      backendReady = false;
    },
    [Symbol.dispose]: () => {
      Reflect.deleteProperty(window, "toolspellDesktop");
    },
  };
};
