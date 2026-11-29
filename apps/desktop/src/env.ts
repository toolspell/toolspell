import { launch, optional, readEnv, settings } from "@toolspell/contracts/config";
import * as Config from "effect/Config";

export const desktopEnv = readEnv(
  Config.all({
    home: optional(settings.TOOLSPELL_HOME),
    port: optional(settings.TOOLSPELL_PORT),
    webOrigin: optional(settings.TOOLSPELL_WEB_URL.pipe(Config.map((url) => url.origin))),
    exitWithStdin: launch.TOOLSPELL_DESKTOP_EXIT_WITH_STDIN.pipe(Config.withDefault(false)),
    devWebSecret: optional(launch.TOOLSPELL_DEV_WEB_SECRET),
  }),
);

// Meant for this process only; the server it starts inherits the rest.
delete process.env.TOOLSPELL_DESKTOP_EXIT_WITH_STDIN;
delete process.env.TOOLSPELL_DEV_WEB_SECRET;

export const inheritedEnv = (): NodeJS.ProcessEnv => ({ ...process.env });
