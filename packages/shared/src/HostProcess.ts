// Adapted from T3 Code (MIT): packages/shared/src/HostProcess.ts.
// @effect-diagnostics nodeBuiltinImport:off -- the OS account's home and the hostname come from node:os.
import * as NodeOS from "node:os";

import * as Context from "effect/Context";

export const Platform = Context.Reference<NodeJS.Platform>(
  "@toolspell/shared/HostProcess/Platform",
  {
    defaultValue: () => process.platform,
  },
);

export const Hostname = Context.Reference<string>("@toolspell/shared/HostProcess/Hostname", {
  defaultValue: () => NodeOS.hostname(),
});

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

/** Where signals and `exit` arrive; tests swap in their own emitter. */
export const Events = Context.Reference<NodeJS.EventEmitter>(
  "@toolspell/shared/HostProcess/Events",
  {
    defaultValue: () => process,
  },
);

/** A thunk: without HOME and a passwd entry (some containers) it throws, and an explicit home needs none. */
export const HomeDirectory = Context.Reference<() => string>(
  "@toolspell/shared/HostProcess/HomeDirectory",
  {
    defaultValue: () => NodeOS.homedir,
  },
);
