// @effect-diagnostics nodeBuiltinImport:off - only node:perf_hooks exposes the event loop delay histogram, and node:os the load average.
// Adapted from T3 Code (MIT): apps/server/src/observability/EventLoopMonitor.ts and Metrics.ts.
import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";

import { makeRotatingFileSink } from "@toolspell/shared/logging";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { ServerConfig } from "../config.ts";

// Subtract the histogram's timer resolution; this can undercount stalls by up to RESOLUTION_MS.
const RESOLUTION_MS = 1000;
const STALL_THRESHOLD_MS = 2000;
export const SAMPLE_INTERVAL = Duration.seconds(30);
const STALL_LOG_MAX_BYTES = 256 * 1024;

const residentBytes = Metric.gauge("toolspell_server_resident_bytes", {
  description: "Resident memory of the server process.",
  attributes: { unit: "By" },
});
const heapUsedBytes = Metric.gauge("toolspell_server_heap_used_bytes", {
  description: "V8 heap in use by the server process.",
  attributes: { unit: "By" },
});
const cpuUtilization = Metric.gauge("toolspell_server_cpu_utilization", {
  description: "CPU time of the server process per wall time; 1 is one full core.",
});
const eventLoopUtilization = Metric.gauge("toolspell_server_event_loop_utilization", {
  description: "Share of time the event loop was busy.",
});
const eventLoopDelayMax = Metric.gauge("toolspell_server_event_loop_delay_max", {
  description: "Longest event loop delay in the last sample, in milliseconds.",
  attributes: { unit: "ms" },
});
const activeResources = Metric.gauge("toolspell_server_active_resources", {
  description: "Handles and requests keeping the event loop alive, such as sockets and timers.",
});

/** Delay in ns, active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxNs: number;
  readonly activeMs: number;
  readonly utilization: number;
  readonly usage: Pick<
    NodeJS.ResourceUsage,
    | "userCPUTime"
    | "systemCPUTime"
    | "majorPageFault"
    | "minorPageFault"
    | "involuntaryContextSwitches"
  >;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly activeResources: number;
  /** Wall time the readings cover. */
  readonly elapsedMs: number;
}

// Node skips the first gap after a reset, so a stall right at a sample boundary can be missed.
const makeNodeSampler = Effect.gen(function* () {
  const histogram = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: RESOLUTION_MS });
      histogram.enable();
      return histogram;
    }),
    (histogram) => Effect.sync(() => histogram.disable()),
  );
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let usage = process.resourceUsage();
  let sampledAt = NodePerfHooks.performance.now();

  return Effect.sync((): EventLoopReadings => {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const nextSampledAt = NodePerfHooks.performance.now();
    const memory = process.memoryUsage();
    const loop = NodePerfHooks.performance.eventLoopUtilization(nextElu, elu);
    const readings: EventLoopReadings = {
      delayMaxNs: histogram.max,
      activeMs: loop.active,
      utilization: loop.utilization,
      usage: {
        userCPUTime: nextUsage.userCPUTime - usage.userCPUTime,
        systemCPUTime: nextUsage.systemCPUTime - usage.systemCPUTime,
        majorPageFault: nextUsage.majorPageFault - usage.majorPageFault,
        minorPageFault: nextUsage.minorPageFault - usage.minorPageFault,
        involuntaryContextSwitches:
          nextUsage.involuntaryContextSwitches - usage.involuntaryContextSwitches,
      },
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      activeResources: process.getActiveResourcesInfo().length,
      elapsedMs: nextSampledAt - sampledAt,
    };
    histogram.reset();
    elu = nextElu;
    usage = nextUsage;
    sampledAt = nextSampledAt;
    return readings;
  });
});

export const stallMs = ({ delayMaxNs, activeMs }: EventLoopReadings) => {
  const delayMs = Math.round(delayMaxNs / 1e6) - RESOLUTION_MS;
  // libuv clocks run during macOS and Windows sleep; idle poll time tells a sleep from a stall.
  if (delayMs <= STALL_THRESHOLD_MS || activeMs < delayMs) return undefined;
  return delayMs;
};

const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);

// Untraced: it runs inside every tick, which has no span of its own.
const recordResources = Effect.fnUntraced(function* (readings: EventLoopReadings) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  const cpu = readings.elapsedMs > 0 ? cpuMs / readings.elapsedMs : 0;
  yield* Metric.update(residentBytes, readings.rssBytes);
  yield* Metric.update(heapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(cpuUtilization, cpu);
  yield* Metric.update(eventLoopUtilization, readings.utilization);
  yield* Metric.update(
    eventLoopDelayMax,
    Math.max(0, Math.round(readings.delayMaxNs / 1e6) - RESOLUTION_MS),
  );
  yield* Metric.update(activeResources, readings.activeResources);
  yield* Effect.logDebug("server resources", {
    rssMb: megabytes(readings.rssBytes),
    heapUsedMb: megabytes(readings.heapUsedBytes),
    cpu: Math.round(cpu * 100) / 100,
    eventLoopUtilization: Math.round(readings.utilization * 100) / 100,
    activeResources: readings.activeResources,
  });
});

const encoder = new TextEncoder();
const encodeStallLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Samples the event loop and the process every 30 s: the readings become metrics and a debug log,
 * and a stall over 2 s a warning, a root span, and a line in `event-loop-stalls.ndjson`.
 */
export const layerWith = (
  makeSampler: Effect.Effect<Effect.Effect<EventLoopReadings>, never, Scope.Scope>,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const path = yield* Path.Path;
      const sample = yield* makeSampler;
      const stallLogPath = path.join(
        path.dirname(config.traceFilePath),
        "event-loop-stalls.ndjson",
      );
      const stallLog = yield* makeRotatingFileSink({
        filePath: stallLogPath,
        maxBytes: STALL_LOG_MAX_BYTES,
        maxFiles: 1,
      }).pipe(
        Effect.catch(() =>
          Effect.as(
            Effect.logWarning("The event loop stall log is unavailable.", {
              filePath: stallLogPath,
            }),
            undefined,
          ),
        ),
      );
      const tick = Effect.gen(function* () {
        const readings = yield* sample;
        yield* recordResources(readings);
        const delayMaxMs = stallMs(readings);
        if (delayMaxMs === undefined) return;
        const { utilization, usage, rssBytes } = readings;
        const attributes = {
          delayMaxMs,
          utilization: Math.round(utilization * 100) / 100,
          cpuUserMs: Math.round(usage.userCPUTime / 1000),
          cpuSystemMs: Math.round(usage.systemCPUTime / 1000),
          majorPageFaults: usage.majorPageFault,
          minorPageFaults: usage.minorPageFault,
          involuntaryContextSwitches: usage.involuntaryContextSwitches,
          rssMb: megabytes(rssBytes),
          loadAverage: Math.round((NodeOS.loadavg()[0] ?? 0) * 10) / 10,
          cpuCount: NodeOS.availableParallelism(),
        };
        yield* Effect.logWarning(`The event loop stalled for ${delayMaxMs} ms.`, attributes).pipe(
          Effect.withSpan("server.eventLoop.stall", { root: true, level: "Warn", attributes }),
        );
        if (stallLog === undefined) return;
        const time = DateTime.formatIso(yield* DateTime.now);
        yield* encodeStallLine({ time, ...attributes }).pipe(
          Effect.flatMap((line) => stallLog.write(encoder.encode(`${line}\n`))),
          Effect.catchTags({
            SchemaError: Effect.die,
            RotatingFileSinkError: () =>
              Effect.logWarning("Could not write the event loop stall log.", {
                filePath: stallLogPath,
              }),
          }),
        );
      });
      // The first sample covers migrations and startup, whose stalls are expected.
      yield* Effect.sleep(SAMPLE_INTERVAL).pipe(
        Effect.andThen(sample),
        Effect.andThen(Effect.sleep(SAMPLE_INTERVAL).pipe(Effect.andThen(tick), Effect.forever)),
        Effect.forkScoped,
      );
    }),
  );

export const layer = layerWith(makeNodeSampler);
