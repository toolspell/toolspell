// Adapted from T3 Code (MIT): scripts/lib/dev-memory-limit.test.ts.
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import {
  defaultDevMemoryLimitBytes,
  enforceDevMemoryLimit,
  parseProcStatParentPid,
  parseProcStatusBytes,
  processTreePids,
} from "./dev-memory-limit.ts";

const GiB = 1024 ** 3;

it("counts RAM and swap for the dev runner's descendants only", () => {
  assert.strictEqual(parseProcStatParentPid("812 (node (vite) 2) S 77 812 812 0 -1"), 77);
  assert.strictEqual(
    parseProcStatusBytes("Name:\tnode\nVmRSS:\t   2048 kB\nVmSwap:\t  1024 kB\nThreads:\t9\n"),
    3 * 1024 * 1024,
  );
  // Listed before its parent, as /proc may order them.
  const processes = [
    { pid: 30, ppid: 20 },
    { pid: 20, ppid: 10 },
    { pid: 11, ppid: 1 },
    { pid: 10, ppid: 1 },
  ];
  assert.deepStrictEqual([...processTreePids(10, processes)].sort(), [10, 20, 30]);
});

it.each([
  ["half of a small machine", 8 * GiB, 4 * GiB],
  ["at most 16 GiB", 64 * GiB, 16 * GiB],
])("defaults the limit to %s", (_name, total, limit) => {
  assert.strictEqual(defaultDevMemoryLimitBytes(total), limit);
});

// The runner and one child at 2 MiB each; another process outside its tree at 1 GiB.
const fakeProc = FileSystem.layerNoop({
  readDirectory: () => Effect.succeed([String(process.pid), "4242", "9999", "self"]),
  readFileString: (path) => {
    const files: Record<string, string> = {
      [`/proc/${process.pid}/stat`]: `${process.pid} (node) S 1 0`,
      [`/proc/${process.pid}/status`]: "VmRSS:\t2048 kB\n",
      "/proc/4242/stat": `4242 (vite (dev)) S ${process.pid} 0`,
      "/proc/4242/status": "VmRSS:\t1024 kB\nVmSwap:\t1024 kB\n",
      "/proc/9999/stat": "9999 (other) S 1 0",
      "/proc/9999/status": "VmRSS:\t1048576 kB\n",
    };
    const file = files[path];
    return file === undefined
      ? Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readFileString",
            pathOrDescriptor: path,
          }),
        )
      : Effect.succeed(file);
  },
});

it.effect.each([
  {
    name: "stops a Linux tree over its limit",
    platform: "linux",
    limit: 3 * 1024 ** 2,
    stops: true,
  },
  {
    name: "keeps a Linux tree under its limit",
    platform: "linux",
    limit: 4 * 1024 ** 2,
    stops: false,
  },
  { name: "never samples with the limit off", platform: "linux", limit: 0, stops: false },
  { name: "never samples off Linux", platform: "darwin", limit: 1, stops: false },
] as const)("$name", ({ platform, limit, stops }) =>
  Effect.gen(function* () {
    const watch = yield* enforceDevMemoryLimit(limit).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.forkChild,
    );
    yield* TestClock.adjust("30 seconds");
    if (!stops) return assert.isUndefined(watch.pollUnsafe());
    const error = yield* Fiber.join(watch).pipe(Effect.flip);
    assert.deepStrictEqual([error.usedBytes, error.limitBytes], [4 * 1024 ** 2, limit]);
  }).pipe(Effect.provide(fakeProc)),
);
