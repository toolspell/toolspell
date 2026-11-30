// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopPreReadyFileSystem.ts.
// @effect-diagnostics nodeBuiltinImport:off - Effect's Node FileSystem is async, and pre-ready startup must not yield before Electron's ready event.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

const systemErrorTag = (cause: unknown): PlatformError.SystemErrorTag => {
  switch ((cause as NodeJS.ErrnoException | undefined)?.code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    default:
      return "Unknown";
  }
};

const make = FileSystem.makeNoop({
  readFileString: (path) =>
    Effect.try({
      try: () => NodeFS.readFileSync(path, "utf8"),
      catch: (cause) =>
        PlatformError.systemError({
          _tag: systemErrorTag(cause),
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: path,
          cause,
        }),
    }),
});

export const layer = Layer.succeed(FileSystem.FileSystem, make);
