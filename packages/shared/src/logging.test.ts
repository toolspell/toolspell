// Adapted from T3 Code (MIT): packages/shared/src/logging.test.ts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { makeRotatingFileSink } from "./logging.ts";

const encoder = new TextEncoder();

const denied = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

it.layer(NodeServices.layer)("rotating file sink", (it) => {
  it.effect("serializes concurrent appends across rotation and resumes an existing file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "async.log");
      yield* fs.writeFileString(`${filePath}.50`, "obsolete");
      const lines = Array.from(
        { length: 100 },
        (_, index) => `${index.toString().padStart(3, "0")}\n`,
      );
      const sink = yield* makeRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* Effect.forEach(lines, (line) => sink.write(encoder.encode(line)), {
        concurrency: "unbounded",
        discard: true,
      });
      const resumed = yield* makeRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* resumed.write(encoder.encode("100\n"));

      assert.isFalse(yield* fs.exists(`${filePath}.50`));
      const backups = (yield* fs.readDirectory(directory))
        .filter((name) => name.startsWith("async.log."))
        .toSorted((a, b) => Number(b.slice(10)) - Number(a.slice(10)));
      const contents = yield* Effect.forEach([...backups, "async.log"], (name) =>
        fs.readFileString(path.join(directory, name)),
      );
      assert.isTrue(contents.every((chunk) => encoder.encode(chunk).byteLength <= 32));
      assert.strictEqual(contents.join(""), `${lines.join("")}100\n`);
    }),
  );

  it.effect("finishes a rotation that a crash interrupted before the next write", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "server.log");
      // The active file was moved aside, a new one started, and the backups never shifted.
      yield* fs.writeFileString(`${filePath}.1`, "oldest\n");
      yield* fs.writeFileString(`${filePath}.rotating`, "older\n");
      yield* fs.writeFileString(filePath, "new\n");

      const sink = yield* makeRotatingFileSink({ filePath, maxBytes: 1_000, maxFiles: 2 });
      yield* sink.write(encoder.encode("next\n"));

      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "server.log",
        "server.log.1",
        "server.log.2",
      ]);
      assert.strictEqual(yield* fs.readFileString(`${filePath}.2`), "oldest\n");
      assert.strictEqual(yield* fs.readFileString(`${filePath}.1`), "older\n");
      assert.strictEqual(yield* fs.readFileString(filePath), "new\nnext\n");
    }),
  );

  it.effect("starts and writes when pruning and reading the size fail", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "server.log");
      yield* fs.writeFileString(`${filePath}.10`, "overflow");
      let statFailures = 1;
      const unreadable = FileSystem.make({
        ...fs,
        readDirectory: (path) => Effect.fail(denied("readDirectory", path)),
        stat: (path) =>
          path === filePath && statFailures-- > 0
            ? Effect.fail(denied("stat", path))
            : fs.stat(path),
      });

      const sink = yield* makeRotatingFileSink({ filePath, maxBytes: 100, maxFiles: 2 }).pipe(
        Effect.provideService(FileSystem.FileSystem, unreadable),
      );
      yield* sink.write(encoder.encode("line\n"));

      assert.strictEqual(yield* fs.readFileString(filePath), "line\n");
    }),
  );

  it.effect("keeps directories in backup slots and rotates the backups below them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "server.log");
      const nested = (slot: number) => path.join(`${filePath}.${slot}`, "nested", "kept");
      for (const slot of [3, 2]) {
        yield* fs.makeDirectory(path.dirname(nested(slot)), { recursive: true });
        yield* fs.writeFileString(nested(slot), "foreign");
      }

      const sink = yield* makeRotatingFileSink({ filePath, maxBytes: 4, maxFiles: 2 });
      for (const line of ["aaa\n", "bbb\n", "ccc\n"]) yield* sink.write(encoder.encode(line));

      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "server.log",
        "server.log.1",
        "server.log.2",
        "server.log.3",
      ]);
      assert.strictEqual(yield* fs.readFileString(nested(3)), "foreign");
      assert.strictEqual(yield* fs.readFileString(nested(2)), "foreign");
      assert.strictEqual(yield* fs.readFileString(`${filePath}.1`), "bbb\n");
      assert.strictEqual(yield* fs.readFileString(filePath), "ccc\n");
    }),
  );

  it.effect("drops the rotated file when a directory holds the only backup slot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "server.log");
      yield* fs.makeDirectory(`${filePath}.1`);

      const sink = yield* makeRotatingFileSink({ filePath, maxBytes: 4, maxFiles: 1 });
      for (const line of ["aaa\n", "bbb\n"]) yield* sink.write(encoder.encode(line));

      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "server.log",
        "server.log.1",
      ]);
      assert.strictEqual((yield* fs.stat(`${filePath}.1`)).type, "Directory");
      assert.strictEqual(yield* fs.readFileString(filePath), "bbb\n");
    }),
  );

  it.effect("starts over when a crash left an unreadable rotation journal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "server.log");
      yield* fs.writeFileString(`${filePath}.rotating`, "older\n");
      yield* fs.writeFileString(`${filePath}.rotating.json`, "{not json");
      yield* fs.writeFileString(filePath, "new\n");

      const sink = yield* makeRotatingFileSink({ filePath, maxBytes: 1_000, maxFiles: 2 });
      yield* sink.write(encoder.encode("next\n"));

      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "server.log",
        "server.log.1",
      ]);
      assert.strictEqual(yield* fs.readFileString(`${filePath}.1`), "older\n");
      assert.strictEqual(yield* fs.readFileString(filePath), "new\nnext\n");
    }),
  );

  it.effect.each([
    { maxBytes: 4, maxFiles: Number.POSITIVE_INFINITY },
    { maxBytes: 4, maxFiles: 1.5 },
    { maxBytes: 4, maxFiles: 0 },
    { maxBytes: 0.5, maxFiles: 2 },
    { maxBytes: Number.NaN, maxFiles: 2 },
  ])("rejects maxBytes $maxBytes and maxFiles $maxFiles before touching the disk", (limits) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "logs", "server.log");

      const refused = yield* Effect.flip(makeRotatingFileSink({ filePath, ...limits }));

      assert.strictEqual(refused._tag, "RotatingFileSinkConfigurationError");
      assert.isFalse(yield* fs.exists(path.dirname(filePath)));
    }),
  );

  it.effect("appends nothing while an earlier rotation cannot be finished", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-logging-" });
      const filePath = path.join(directory, "server.log");
      const journal = `${filePath}.rotating.json`;
      // A rotation that committed, but whose journal could not be cleaned up yet.
      yield* fs.writeFileString(journal, "{}");
      yield* fs.writeFileString(filePath, "full");
      let journalLocked = true;
      const locked = FileSystem.make({
        ...fs,
        remove: (path, options) =>
          path === journal && journalLocked
            ? Effect.fail(denied("remove", path))
            : fs.remove(path, options),
      });
      const sink = yield* makeRotatingFileSink({ filePath, maxBytes: 4, maxFiles: 2 }).pipe(
        Effect.provideService(FileSystem.FileSystem, locked),
      );

      const refused = yield* Effect.flip(sink.write(encoder.encode("more")));
      assert.deepStrictEqual(
        [refused._tag, refused.operation],
        ["RotatingFileSinkError", "rotate"],
      );
      assert.strictEqual(yield* fs.readFileString(filePath), "full");

      journalLocked = false;
      yield* sink.write(encoder.encode("more"));
      assert.isFalse(yield* fs.exists(journal));
      assert.strictEqual(yield* fs.readFileString(`${filePath}.1`), "full");
      assert.strictEqual(yield* fs.readFileString(filePath), "more");
    }),
  );
});
