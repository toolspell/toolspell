import { optional, readEnv, settings } from "@toolspell/contracts/config";
import * as Config from "effect/Config";

/** The Toolspell settings scripts read, parsed once when a script starts. */
export const scriptEnv = readEnv(
  Config.all({
    portOffset: optional(settings.TOOLSPELL_PORT_OFFSET),
    devInstance: optional(settings.TOOLSPELL_DEV_INSTANCE),
    toolsDir: optional(settings.TOOLSPELL_TOOLS_DIR),
  }),
);
