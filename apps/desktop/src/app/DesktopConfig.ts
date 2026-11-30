// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopConfig.ts.
import { launch, settings, settingsOnly } from "@toolspell/shared/config";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

const DesktopConfig = Config.all({
  home: settings.TOOLSPELL_HOME.pipe(Config.option),
  port: settings.TOOLSPELL_PORT.pipe(Config.option),
  webOrigin: settings.TOOLSPELL_WEB_URL.pipe(
    Config.map((url) => url.origin),
    Config.option,
  ),
  exitWithStdin: launch.TOOLSPELL_DESKTOP_EXIT_WITH_STDIN.pipe(Config.withDefault(false)),
  devWebSecret: launch.TOOLSPELL_DEV_WEB_SECRET.pipe(Config.option),
});

/** Meant for this process only; the server it starts inherits the rest of the environment. */
const LAUNCHER_ONLY = ["TOOLSPELL_DESKTOP_EXIT_WITH_STDIN", "TOOLSPELL_DEV_WEB_SECRET"];

/** Reads the config once, then removes the values the server must not inherit. */
export const read = Effect.gen(function* () {
  const config = yield* DesktopConfig;
  const env = yield* HostProcess.Environment;
  for (const name of LAUNCHER_ONLY) delete env[name];
  return config;
});

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

/**
 * A development run fills in unset settings from its checkout's `.env`; a packaged app reads
 * none. Pre-ready startup reads it, so the file system here must be synchronous.
 */
export const layer = (app: { readonly isPackaged: boolean; readonly appPath: string }) =>
  ConfigProvider.layer(
    Effect.gen(function* () {
      const env = ConfigProvider.fromEnv({ env: compactEnv(yield* HostProcess.Environment) });
      if (app.isPackaged) return env;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return yield* fs.readFileString(path.resolve(app.appPath, "../../.env")).pipe(
        Effect.map((contents) =>
          ConfigProvider.orElse(env, settingsOnly(ConfigProvider.fromDotEnvContents(contents))),
        ),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(env)),
      );
    }),
  );

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  Layer.mergeAll(
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) })),
    Layer.succeed(HostProcess.Environment, { ...env }),
  );
