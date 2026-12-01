// Adapted from T3 Code (MIT): packages/shared/src/atomicWrite.test.ts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { writeFileStringAtomically } from "./atomicWrite.ts";
import * as HostProcess from "./HostProcess.ts";

const renameError = (code: string, path: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "rename",
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`${code}, rename`), { code }),
  });

it.layer(NodeServices.layer)("writeFileStringAtomically", (it) => {
  it.effect("replaces the file and leaves nothing beside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-atomic-write-" });
      const filePath = path.join(root, "nested", "state.json");

      yield* writeFileStringAtomically({ filePath, contents: "first" });
      yield* writeFileStringAtomically({ filePath, contents: "second" });

      assert.strictEqual(yield* fs.readFileString(filePath), "second");
      assert.deepStrictEqual(yield* fs.readDirectory(path.dirname(filePath)), ["state.json"]);
    }),
  );

  it.effect("keeps a symlinked file linked and rewrites its destination", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-atomic-write-" });
      const destination = path.join(root, "dotfiles", "settings.json");
      const link = path.join(root, "home", "settings.json");
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* fs.writeFileString(destination, "before");
      yield* fs.symlink(destination, link);

      yield* writeFileStringAtomically({ filePath: link, contents: "after" });

      assert.strictEqual(yield* fs.readLink(link), destination);
      assert.strictEqual(yield* fs.readFileString(destination), "after");
    }),
  );

  it.effect("fails on a symlink cycle without replacing either link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-atomic-write-" });
      const first = path.join(root, "first.json");
      const second = path.join(root, "second.json");
      yield* fs.symlink(second, first);
      yield* fs.symlink(first, second);

      const result = yield* Effect.exit(
        writeFileStringAtomically({ filePath: first, contents: "after" }),
      );

      assert.isTrue(Exit.isFailure(result));
      assert.strictEqual(yield* fs.readLink(first), second);
      assert.strictEqual(yield* fs.readLink(second), first);
    }),
  );

  // Windows chmod toggles only the write bit, so it has no modes to keep.
  const isWindows = HostProcess.Platform.defaultValue() === "win32";

  it.effect.each(isWindows ? [] : ["644", "444"])(
    "keeps the %s permissions of the file it replaces",
    (octal) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        const mode = Number.parseInt(octal, 8);
        yield* fs.writeFileString(filePath, "before");
        yield* fs.chmod(filePath, mode);

        yield* writeFileStringAtomically({ filePath, contents: "after" });

        assert.strictEqual((yield* fs.stat(filePath)).mode & 0o777, mode);
        assert.strictEqual(yield* fs.readFileString(filePath), "after");
      }),
  );

  it.effect.runIf(isWindows)("replaces a writable file and refuses a read-only one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-atomic-write-" });
      const writable = path.join(root, "writable.json");
      const readOnly = path.join(root, "read-only.json");
      yield* fs.writeFileString(writable, "before");
      yield* fs.writeFileString(readOnly, "before");
      yield* fs.chmod(readOnly, 0o444);

      yield* writeFileStringAtomically({ filePath: writable, contents: "after" });
      const refused = yield* Effect.exit(
        writeFileStringAtomically({ filePath: readOnly, contents: "after" }),
      );

      assert.strictEqual(yield* fs.readFileString(writable), "after");
      assert.isTrue(Exit.isFailure(refused));
      assert.strictEqual(yield* fs.readFileString(readOnly), "before");
    }),
  );

  it.effect.skipIf(isWindows)("creates a new file readable only by its owner", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-atomic-write-" });
      const filePath = path.join(root, "settings.json");

      yield* writeFileStringAtomically({ filePath, contents: "fresh" });

      assert.strictEqual(((yield* fs.stat(filePath)).mode & 0o777).toString(8), "600");
    }),
  );

  it.effect("does not replace a newer save that landed while a Windows lock held the file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-atomic-write-" });
      const filePath = path.join(root, "settings.json");
      yield* fs.writeFileString(filePath, "before");
      const firstAttempt = yield* Deferred.make<void>();
      let attempts = 0;
      const lockedOnce = FileSystem.make({
        ...fs,
        rename: (from, to) =>
          Effect.suspend(() => {
            attempts += 1;
            return attempts === 1
              ? Deferred.succeed(firstAttempt, undefined).pipe(
                  Effect.andThen(Effect.fail(renameError("EBUSY", to))),
                )
              : fs.rename(from, to);
          }),
      });

      const stale = yield* writeFileStringAtomically({ filePath, contents: "stale" }).pipe(
        Effect.provideService(FileSystem.FileSystem, lockedOnce),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(firstAttempt);
      yield* writeFileStringAtomically({ filePath, contents: "newer" });

      yield* TestClock.adjust("100 millis");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(stale)));
      assert.strictEqual(yield* fs.readFileString(filePath), "newer");
      assert.deepStrictEqual(yield* fs.readDirectory(root), ["settings.json"]);
    }),
  );
});
