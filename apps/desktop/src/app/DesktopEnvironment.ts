// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopEnvironment.ts.
import * as HostProcess from "@toolspell/shared/HostProcess";
import { resolveHomeDir } from "@toolspell/shared/runtimeState";
import type * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";

import type { ElectronAppMetadata } from "../electron/ElectronApp.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import { resolveLaunchMode, type LaunchMode } from "./DesktopLaunchMode.ts";

export interface DesktopEnvironmentInput extends ElectronAppMetadata {
  /** The directory of the main bundle, beside which the preload bundle lies. */
  readonly dirname: string;
  readonly stdinIsTerminal: boolean;
}

export interface DesktopIcons {
  readonly dock: string;
  readonly window: string;
}

export class DesktopEnvironment extends Context.Service<
  DesktopEnvironment,
  {
    readonly path: Path.Path;
    readonly platform: NodeJS.Platform;
    readonly isPackaged: boolean;
    readonly isDevelopment: boolean;
    readonly appName: string;
    readonly appVersion: string;
    readonly electronVersion: string;
    readonly launchMode: LaunchMode;
    readonly launchReason: string;
    /** Never shown, and nothing native pops up; agents drive and capture it over CDP. */
    readonly background: boolean;
    readonly userDataPath: string;
    readonly desktopSettingsPath: string;
    /** None leaves the logs where Electron puts them by default. */
    readonly logDir: Option.Option<string>;
    readonly preloadPath: string;
    readonly serverEntryPath: string;
    /** The built web client the server bundle ships, which the window loads without dev Vite. */
    readonly clientAssetsDir: string;
    /** The home the server runs in, resolved as the server would, so the app can check its lock. */
    readonly serverHome: string;
    readonly devIcons: Option.Option<DesktopIcons>;
    /** The dev runner fixes the port, because Vite proxies to it. */
    readonly configuredPort: Option.Option<number>;
    /** The dev runner's Vite, which a development window's scheme forwards to instead of the files. */
    readonly devWebOrigin: Option.Option<string>;
    /** dev:desktop's shared secret; Vite answers challenges with it. */
    readonly devWebSecret: Option.Option<Redacted.Redacted<string>>;
    /** A launcher holds stdin open and the app quits when it closes. */
    readonly exitWithStdin: boolean;
  }
>()("@toolspell/desktop/app/DesktopEnvironment") {}

const make = Effect.fn("DesktopEnvironment.make")(function* (
  input: DesktopEnvironmentInput,
): Effect.fn.Return<DesktopEnvironment["Service"], Config.ConfigError, Path.Path> {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const config = yield* DesktopConfig.read;
  const isDevelopment = !input.isPackaged;
  // A packaged app opened from Finder or the Start menu has no terminal, but a person opened it.
  const launch = resolveLaunchMode({
    argv: yield* HostProcess.Arguments,
    env: yield* HostProcess.Environment,
    interactive: input.isPackaged || input.stdinIsTerminal,
  });
  const appName = isDevelopment ? "Toolspell Dev" : "Toolspell";
  // A dev profile sits in the checkout's dev home, so checkouts run side by side.
  const devHome = isDevelopment ? config.home : Option.none<string>();
  const userDataPath = Option.match(devHome, {
    onNone: () => path.join(input.appDataPath, appName),
    onSome: (home) => path.join(home, "desktop"),
  });
  const devIconDirectory = path.resolve(input.appPath, "../../assets/dev");
  const serverHome = resolveHomeDir(Option.getOrUndefined(config.home), {
    homedir: yield* HostProcess.HomeDirectory,
    platform,
    // In development the server runs from this checkout.
    checkout: () => (isDevelopment ? path.resolve(input.appPath, "../..") : undefined),
  });

  return DesktopEnvironment.of({
    path,
    platform,
    isPackaged: input.isPackaged,
    isDevelopment,
    appName,
    appVersion: input.appVersion,
    electronVersion: input.electronVersion,
    launchMode: launch.mode,
    launchReason: launch.reason,
    background: launch.mode === "background",
    userDataPath,
    desktopSettingsPath: path.join(userDataPath, "desktop-settings.json"),
    logDir: Option.map(devHome, () => path.join(userDataPath, "logs")),
    preloadPath: path.join(input.dirname, "preload.cjs"),
    // Packaged builds ship the bundled server; in development it runs from source.
    serverEntryPath: input.isPackaged
      ? path.join(input.resourcesPath, "server", "bin.mjs")
      : path.join(input.appPath, "..", "server", "src", "bin.ts"),
    clientAssetsDir: input.isPackaged
      ? path.join(input.resourcesPath, "server", "client")
      : path.join(input.appPath, "..", "server", "dist", "client"),
    serverHome,
    devIcons: isDevelopment
      ? Option.some({
          dock: path.join(devIconDirectory, "macos-1024.png"),
          window: path.join(
            devIconDirectory,
            platform === "win32" ? "windows.ico" : "universal-1024.png",
          ),
        })
      : Option.none(),
    configuredPort: config.port,
    devWebOrigin: isDevelopment ? config.webOrigin : Option.none(),
    devWebSecret: config.devWebSecret,
    exitWithStdin: config.exitWithStdin,
  });
});

export const layer = (input: DesktopEnvironmentInput) =>
  Layer.effect(DesktopEnvironment, make(input));

const testDefaults: Omit<DesktopEnvironment["Service"], "path"> = {
  platform: "darwin",
  isPackaged: false,
  isDevelopment: true,
  appName: "Toolspell Dev",
  appVersion: "0.0.0",
  electronVersion: "0.0.0",
  launchMode: "foreground",
  launchReason: "a person launched it",
  background: false,
  userDataPath: "/toolspell/desktop",
  desktopSettingsPath: "/toolspell/desktop/desktop-settings.json",
  logDir: Option.some("/toolspell/desktop/logs"),
  preloadPath: "/toolspell/dist-electron/preload.cjs",
  serverEntryPath: "/toolspell/apps/server/src/bin.ts",
  clientAssetsDir: "/toolspell/apps/server/dist/client",
  serverHome: "/toolspell/.toolspell",
  devIcons: Option.none(),
  configuredPort: Option.none(),
  devWebOrigin: Option.none(),
  devWebSecret: Option.none(),
  exitWithStdin: false,
};

export const layerTest = (overrides: Partial<DesktopEnvironment["Service"]> = {}) =>
  Layer.effect(
    DesktopEnvironment,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return DesktopEnvironment.of({ ...testDefaults, path, ...overrides });
    }),
  );
