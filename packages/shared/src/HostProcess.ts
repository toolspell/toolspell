// Adapted from T3 Code (MIT): packages/shared/src/HostProcess.ts.
import * as Context from "effect/Context";

export const Platform = Context.Reference<NodeJS.Platform>(
  "@toolspell/shared/HostProcess/Platform",
  {
    defaultValue: () => process.platform,
  },
);

export const Environment = Context.Reference<NodeJS.ProcessEnv>(
  "@toolspell/shared/HostProcess/Environment",
  {
    // oxlint-disable-next-line node/no-process-env -- the one place the live environment enters Effect code
    defaultValue: () => process.env,
  },
);

export const ExecutablePath = Context.Reference<string>(
  "@toolspell/shared/HostProcess/ExecutablePath",
  {
    defaultValue: () => process.execPath,
  },
);

export const Arguments = Context.Reference<ReadonlyArray<string>>(
  "@toolspell/shared/HostProcess/Arguments",
  {
    defaultValue: () => process.argv,
  },
);
