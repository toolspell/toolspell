// Adapted from T3 Code (MIT): packages/shared/src/atomicWrite.ts and symlink.ts.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.realPath uses callback fs.realpath, which folds `..` before following links; only the native promise form resolves it like the kernel.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";

import * as HostProcess from "./HostProcess.ts";

/** Windows open-file locks block renames; the same codes can mean permanent denial, so bound retries. */
const isWindowsRenameLock = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
};

const LOCKED_RENAME_RETRIES = 20;
const LOCKED_RENAME_RETRY_DELAY = "100 millis";
const MAX_SYMLINK_HOPS = 40;

// Saves keep the replaced file's mode and create new files owner-only; chmod, since the umask narrows an open mode.
const replacedMode = (fs: FileSystem.FileSystem, targetPath: string) =>
  fs.stat(targetPath).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0o600),
    ),
  );

const isUnsupportedSync = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EINVAL" || code === "ENOTSUP" || code === "ENOSYS";
};

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const isNotASymlink = (error: PlatformError.PlatformError) =>
  isNotFound(error) ||
  (error.cause instanceof Error && "code" in error.cause && error.cause.code === "EINVAL");

/**
 * The rename target, so a linked file keeps its link. Fails on a cycle, an overly long chain, or
 * an unreadable link rather than handing back a link that a rename would replace.
 */
const resolveSymlinkTarget = Effect.fn("atomicWrite.resolveSymlinkTarget")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(filePath);
  // The terminal file needs a probe after the last permitted link is followed.
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    const link = yield* fs.readLink(current).pipe(
      Effect.asSome,
      Effect.catchIf(isNotASymlink, () => Effect.succeedNone),
    );
    if (Option.isNone(link)) return current;
    if (path.sep === "/") {
      const rawTarget = path.isAbsolute(link.value)
        ? link.value
        : `${path.dirname(current)}/${link.value}`;
      const traversal = /^.*\/\.\.(?=\/|$)/s.exec(rawTarget)?.[0];
      if (traversal !== undefined) {
        const directory = yield* Effect.tryPromise({
          try: () => NodeFS.promises.realpath(traversal),
          catch: (cause) =>
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: "realPath",
              pathOrDescriptor: traversal,
              cause,
            }),
        });
        current = path.resolve(directory, `.${rawTarget.slice(traversal.length)}`);
        continue;
      }
    }
    // A relative target is relative to where the link really lives, which differs from its
    // lexical parent when that parent is itself a symlink.
    const linkDirectory = yield* fs
      .realPath(path.dirname(current))
      .pipe(Effect.catchIf(isNotFound, () => Effect.succeed(path.dirname(current))));
    current = path.resolve(linkDirectory, link.value);
  }
  return yield* PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "readLink",
    description: "Too many levels of symbolic links",
    pathOrDescriptor: filePath,
  });
});

/**
 * Persists the entries just created, linked or renamed in a directory, which syncing the files does
 * not. A directory without read access cannot be opened to sync, and changing entries in one needs
 * only write and search access, so that change stands; Windows cannot open a directory at all.
 */
export const syncDirectory = Effect.fn("atomicWrite.syncDirectory")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  if ((yield* HostProcess.Platform) === "win32") return;
  yield* fs.open(directory, { flag: "r" }).pipe(
    Effect.flatMap((handle) => handle.sync),
    Effect.scoped,
    Effect.catchIf(
      (error) => error.reason._tag === "PermissionDenied" || isUnsupportedSync(error),
      (error) => Effect.logWarning(error),
    ),
  );
});

/** Writes beside the target and renames, so a reader never sees half a file. */
export const writeFileStringAtomically = Effect.fn("atomicWrite.writeFileStringAtomically")(
  function* (input: { readonly filePath: string; readonly contents: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const targetPath = yield* resolveSymlinkTarget(input.filePath);
    const targetDirectory = path.dirname(targetPath);

    yield* fs.makeDirectory(targetDirectory, { recursive: true });
    // Cleanup failure must not fail a write that already landed.
    const tempDirectory = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory: targetDirectory, prefix: "toolspell-write-" }),
      (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
    );
    const tempPath = path.join(tempDirectory, "contents.tmp");

    // One write-only handle: a reopen fails when the umask or the chmod drops access.
    // Without the sync, a crash soon after the rename can leave the target empty.
    // Closed before the rename, which Windows refuses for open files.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(tempPath, { flag: "w" });
        yield* file.writeAll(new TextEncoder().encode(input.contents));
        if (platform !== "win32") {
          yield* fs.chmod(tempPath, yield* replacedMode(fs, targetPath));
        }
        yield* file.sync;
      }),
    );
    if (platform !== "win32") {
      yield* fs.rename(tempPath, targetPath);
      return yield* syncDirectory(targetDirectory);
    }

    // Stop retrying if another save changes the target; read-only targets also return permanent EPERM.
    const targetVersion = fs.stat(targetPath).pipe(
      Effect.map((info) => ({
        id: `${Option.getOrUndefined(info.ino)}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`,
        readOnly: (info.mode & 0o200) === 0,
      })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ id: "missing", readOnly: false }),
      ),
      Effect.option,
    );
    const before = yield* targetVersion;
    const firstAttempt = yield* Effect.result(fs.rename(tempPath, targetPath));
    if (Result.isSuccess(firstAttempt)) return;
    const lockError = firstAttempt.failure;
    if (!isWindowsRenameLock(lockError) || Option.isNone(before) || before.value.readOnly) {
      return yield* lockError;
    }
    for (let retry = 0; retry < LOCKED_RENAME_RETRIES; retry += 1) {
      yield* Effect.sleep(LOCKED_RENAME_RETRY_DELAY);
      const current = yield* targetVersion;
      if (Option.isNone(current) || current.value.id !== before.value.id) break;
      const attempt = yield* Effect.result(fs.rename(tempPath, targetPath));
      if (Result.isSuccess(attempt)) return;
      if (!isWindowsRenameLock(attempt.failure)) return yield* attempt.failure;
    }
    return yield* lockError;
  },
  Effect.scoped,
);
