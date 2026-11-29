import { optional, readEnv, settings } from "@toolspell/contracts/config";
import * as Config from "effect/Config";

// Separate reads, so a bad dev-port setting cannot break the commit hook's gitleaks run.
export const devRunnerEnv = () =>
  readEnv(
    Config.all({
      portOffset: optional(settings.TOOLSPELL_PORT_OFFSET),
      devInstance: optional(settings.TOOLSPELL_DEV_INSTANCE),
    }),
  );

export const toolsDir = () => readEnv(optional(settings.TOOLSPELL_TOOLS_DIR));
