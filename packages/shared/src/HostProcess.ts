// Adapted from T3 Code (MIT): packages/shared/src/HostProcess.ts.
import * as Context from "effect/Context";

export const Platform = Context.Reference<NodeJS.Platform>(
  "@toolspell/shared/HostProcess/Platform",
  {
    defaultValue: () => process.platform,
  },
);
