// formatBytes adapted from T3 Code (MIT): apps/server/src/cli/doctor.ts.
import { settings } from "@toolspell/shared/config";
import { resolveHomeDir, type RunningServer } from "@toolspell/shared/runtimeState";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Flag } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";

export const homeDirFlag = Flag.String("home-dir").pipe(
  Flag.withDescription(
    "Data directory (default ~/.toolspell, or the checkout's .toolspell when run from source). Runtime state lives in its userdata.",
  ),
  Flag.withFallbackConfig(settings.TOOLSPELL_HOME),
  Flag.optional,
);

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);

export const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const serverHomeDir = (flag: Option.Option<string>) =>
  resolveHomeDir(Option.getOrUndefined(flag), ServerConfig.serverHomeHost);

/**
 * The config of a CLI command that works on a home's storage, beside its running server or
 * instead of one. Only the home matters, and the running server's mode and host, which decide the
 * auth policy its grants follow; the running server's record has its origins.
 */
export const layerCommandConfig = (
  homeDir: Option.Option<string>,
  running?: Pick<RunningServer, "mode" | "host">,
) =>
  ServerConfig.layer({
    version: packageJson.version,
    mode: running?.mode ?? "web",
    homeDir: serverHomeDir(homeDir),
    host: running?.host ?? "127.0.0.1",
    port: 0,
    webOrigin: Option.none(),
    staticDir: Option.none(),
    devAllowedOrigins: [],
    bootstrapToken: Option.none(),
    bootstrapSecret: Option.none(),
  });

// Pick the unit after rounding, so a size just under 1 GiB reads "1.00 GiB", not "1024.0 MiB".
export const formatBytes = (bytes: number) => {
  const mebibytes = (bytes / 1024 ** 2).toFixed(1);
  const kibibytes = Math.ceil(bytes / 1024);
  return Number(mebibytes) >= 1024
    ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : kibibytes >= 1024
      ? `${mebibytes} MiB`
      : `${kibibytes} KiB`;
};
