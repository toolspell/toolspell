import { launch, optional, readEnv, settings } from "@toolspell/contracts/config";
import { app } from "electron";
import * as Config from "effect/Config";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// A development run fills in unset values from its checkout's `.env`; a packaged app reads none.
const dotEnvPath = app.isPackaged ? undefined : NodePath.resolve(app.getAppPath(), "../../.env");

export const desktopEnv = readEnv(
  Config.all({
    home: optional(settings.TOOLSPELL_HOME),
    port: optional(settings.TOOLSPELL_PORT),
    webOrigin: optional(settings.TOOLSPELL_WEB_URL.pipe(Config.map((url) => url.origin))),
    exitWithStdin: launch.TOOLSPELL_DESKTOP_EXIT_WITH_STDIN.pipe(Config.withDefault(false)),
    devWebSecret: optional(launch.TOOLSPELL_DEV_WEB_SECRET),
  }),
  dotEnvPath === undefined || !NodeFS.existsSync(dotEnvPath)
    ? undefined
    : NodeFS.readFileSync(dotEnvPath, "utf8"),
);

// Meant for this process only; the server it starts inherits the rest.
delete process.env.TOOLSPELL_DESKTOP_EXIT_WITH_STDIN;
delete process.env.TOOLSPELL_DEV_WEB_SECRET;

export const inheritedEnv = (): NodeJS.ProcessEnv => ({ ...process.env });
