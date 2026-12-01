// Adapted from T3 Code (MIT): apps/server/src/observability/EventLoopMonitor.test.ts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as EventLoopMonitor from "./EventLoopMonitor.ts";

const ms = (value: number) => value * 1e6;

// Node reports a stall of S as a gap of up to S + 1 s, the histogram resolution.
const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxNs: ms(5_950),
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  activeResources: 12,
  elapsedMs: 30_000,
};
const calm: EventLoopMonitor.EventLoopReadings = { ...stalled, delayMaxNs: ms(1_200) };

describe("EventLoopMonitor", () => {
  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep = { ...stalled, delayMaxNs: ms(600_000), activeMs: 900 };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_000);
    assert.isUndefined(EventLoopMonitor.stallMs(calm));
  });

  it.effect("warns about a stall over 2 s after startup, and records it beside the trace", () =>
    Effect.gen(function* () {
      const warnings = yield* Queue.unbounded<string>();
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") {
          Queue.offerUnsafe(warnings, String(Array.isArray(message) ? message[0] : message));
        }
      });
      // The stall line goes through the real file system; its append completing is the milestone.
      const appended = yield* Queue.unbounded<string>();
      const observedFileSystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fs) =>
          FileSystem.FileSystem.of({
            ...fs,
            writeFile: (filePath, data, options) =>
              fs
                .writeFile(filePath, data, options)
                .pipe(Effect.tap(Queue.offer(appended, filePath))),
          }),
        ),
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-stalls-" });
      const stallLogPath = path.join(dir, "event-loop-stalls.ndjson");
      // Startup's sample stalls too; it is expected and not reported.
      const readings = [stalled, calm, stalled];
      const sampler = Effect.succeed(Effect.sync(() => readings.shift() ?? calm));
      yield* Layer.build(
        EventLoopMonitor.layerWith(sampler).pipe(
          Layer.provide(
            ServerConfig.layerTest({ traceFilePath: path.join(dir, "server.trace.ndjson") }),
          ),
          Layer.provide(observedFileSystem),
        ),
      ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      const advance = TestClock.adjust(EventLoopMonitor.SAMPLE_INTERVAL);
      yield* advance;
      yield* advance;
      yield* advance;
      // Samples are taken in order, so a warning for an earlier one would come out first.
      assert.strictEqual(yield* Queue.take(warnings), "The event loop stalled for 4950 ms.");
      assert.strictEqual(yield* Queue.take(appended), stallLogPath);
      assert.strictEqual(yield* Queue.size(warnings), 0);
      assert.strictEqual(yield* Queue.size(appended), 0);
      const line = JSON.parse(yield* fs.readFileString(stallLogPath));
      assert.deepInclude(line, { delayMaxMs: 4950, rssMb: 1536 });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
