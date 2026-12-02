import { optional, readEnv, settings } from "@toolspell/shared/config";
import * as Config from "effect/Config";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const dotEnvPath = NodePath.resolve(import.meta.dirname, "..", "..", ".env");

/** The checkout's `.env` fills in what the environment leaves unset. */
const read = <A>(config: Config.Config<A>) =>
  readEnv(
    config,
    NodeFS.existsSync(dotEnvPath) ? NodeFS.readFileSync(dotEnvPath, "utf8") : undefined,
  );

// Separate reads, so a bad dev-port setting cannot break the commit hook's gitleaks run.
export const devRunnerEnv = () =>
  read(
    Config.all({
      portOffset: optional(settings.TOOLSPELL_PORT_OFFSET),
      devInstance: optional(settings.TOOLSPELL_DEV_INSTANCE),
    }),
  );

// Read only when `--memory-limit-gb` is absent, so a good flag beats a bad setting.
export const devMemoryLimitGbEnv = () => read(optional(settings.TOOLSPELL_DEV_MEMORY_LIMIT_GB));

export const toolsDir = () => read(optional(settings.TOOLSPELL_TOOLS_DIR));
