// Adapted from T3 Code (MIT): apps/server/src/cli/trace.ts and the trace file reader in
// apps/server/src/diagnostics/TraceDiagnostics.ts.
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";

import { ServerConfig } from "../config.ts";
import { homeDirFlag, layerCommandConfig } from "./config.ts";

class TraceFileReadError extends Schema.TaggedError<TraceFileReadError>()("TraceFileReadError", {
  traceFilePath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Could not read the trace file ${this.traceFilePath}.`;
  }
}

const SHORTHAND_UNITS: Record<string, Duration.Unit> = {
  ms: "millis",
  s: "seconds",
  m: "minutes",
  h: "hours",
  d: "days",
  w: "weeks",
};

const parseDuration = (input: string) => {
  const trimmed = input.trim();
  const shorthand = /^(\d+)\s*(ms|s|m|h|d|w)$/i.exec(trimmed);
  const unit =
    shorthand?.[2] === undefined ? undefined : SHORTHAND_UNITS[shorthand[2].toLowerCase()];
  return shorthand?.[1] !== undefined && unit !== undefined
    ? Duration.fromInput(`${Number(shorthand[1])} ${unit}`)
    : Duration.fromInput(trimmed as Duration.Input);
};

const DurationFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Duration,
    SchemaTransformation.transformEffect({
      decode: (value) =>
        Effect.fromOption(parseDuration(value)).pipe(
          Effect.mapError(
            () =>
              new SchemaIssue.InvalidValue({
                message: "Invalid duration. Use values like 30m, 2h, 7d, or 15 minutes.",
              }),
          ),
        ),
      encode: (duration) => Effect.succeed(Duration.format(duration)),
    }),
  ),
);

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const decodeSpanLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      durationMs: Schema.Finite,
      endTimeUnixNano: Schema.Union([Schema.BigIntFromString, Schema.FiniteFromString]),
      // Server spans carry `exit`; client spans carry the OTLP status, where code 2 is an error.
      exit: Schema.optional(Schema.Struct({ _tag: Schema.String })),
      status: Schema.optional(Schema.Struct({ code: Schema.optional(Schema.Unknown) })),
    }),
  ),
);

/** Counts and latency per span name, from trace file lines, optionally within a window. */
const makeTraceSpanSummary = (window?: {
  readonly nowMs: number;
  readonly duration: Duration.Duration;
}) => {
  const sinceNanos =
    window && Duration.isFinite(window.duration)
      ? BigInt(window.nowMs) * 1_000_000n - Duration.toNanosUnsafe(window.duration)
      : undefined;
  const byName = new Map<
    string,
    { durations: Array<number>; interrupted: number; failures: number }
  >();
  let spanCount = 0;
  let skippedLineCount = 0;
  let firstEndMs = Infinity;
  let lastEndMs = -Infinity;

  const addLine = (line: string) => {
    if (line.trim().length === 0) return;
    const span = Option.getOrUndefined(decodeSpanLine(line));
    if (span === undefined) {
      skippedLineCount += 1;
      return;
    }
    const endNanos =
      typeof span.endTimeUnixNano === "bigint"
        ? span.endTimeUnixNano
        : BigInt(Math.trunc(span.endTimeUnixNano));
    const endMs = Number(endNanos / 1_000_000n);
    // The report prints end times as dates, so skip ones outside the Date range.
    if (Option.isNone(DateTime.make(endMs))) {
      skippedLineCount += 1;
      return;
    }
    if (sinceNanos !== undefined && endNanos < sinceNanos) return;
    spanCount += 1;
    firstEndMs = Math.min(firstEndMs, endMs);
    lastEndMs = Math.max(lastEndMs, endMs);
    const stats = byName.get(span.name) ?? { durations: [], interrupted: 0, failures: 0 };
    stats.durations.push(span.durationMs);
    if (span.exit?._tag === "Interrupted") stats.interrupted += 1;
    if (span.exit?._tag === "Failure" || String(span.status?.code) === "2") stats.failures += 1;
    byName.set(span.name, stats);
  };

  const finish = () => {
    const minutes = (lastEndMs - firstEndMs) / 60_000;
    const spans = [...byName]
      .map(([name, { durations, interrupted, failures }]) => {
        const sorted = durations.toSorted((left, right) => left - right);
        const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? 0;
        return {
          name,
          count: sorted.length,
          perMinute: minutes > 0 ? sorted.length / minutes : undefined,
          p50Ms: percentile(0.5),
          p90Ms: percentile(0.9),
          maxMs: sorted.at(-1) ?? 0,
          interrupted,
          failures,
        };
      })
      .toSorted((left, right) => right.count - left.count || left.name.localeCompare(right.name));
    return { spanCount, skippedLineCount, firstEndMs, lastEndMs, minutes, spans };
  };

  return { addLine, finish };
};

type TraceSummary = ReturnType<ReturnType<typeof makeTraceSpanSummary>["finish"]>;

const formatSkippedLines = (count: number) =>
  count === 1 ? "Skipped 1 line that is not a span." : `Skipped ${count} lines that are not spans.`;

const formatMs = (ms: number) =>
  Math.round(ms) < 1_000 ? `${Math.round(ms)}ms` : `${Math.round(ms / 100) / 10}s`;

const formatTraceSummary = (summary: TraceSummary, limit: number) => {
  const header = ["span", "count", "/min", "p50", "p90", "max", "interrupted", "failed"];
  const rows = summary.spans
    .slice(0, limit)
    .map((span) => [
      span.name,
      String(span.count),
      span.perMinute === undefined
        ? "-"
        : span.perMinute < 0.1
          ? "<0.1"
          : span.perMinute.toFixed(1),
      formatMs(span.p50Ms),
      formatMs(span.p90Ms),
      formatMs(span.maxMs),
      String(span.interrupted),
      String(span.failures),
    ]);
  const table = [header, ...rows];
  const widths = header.map((_, column) =>
    table.reduce((max, row) => Math.max(max, row[column]?.length ?? 0), 0),
  );
  const formatIso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const hiddenCount = summary.spans.length - limit;
  return [
    `${summary.spanCount} ${summary.spanCount === 1 ? "span" : "spans"} ended from ${formatIso(summary.firstEndMs)} to ${formatIso(summary.lastEndMs)} (${summary.minutes.toFixed(1).replace(/\.0+$/, "")} min).`,
    ...(summary.skippedLineCount > 0 ? [formatSkippedLines(summary.skippedLineCount)] : []),
    "",
    ...table.map((row) =>
      row
        .map((cell, column) =>
          column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0),
        )
        .join("  "),
    ),
    ...(hiddenCount > 0
      ? [
          "",
          `${hiddenCount} more ${hiddenCount === 1 ? "span name" : "span names"}. Use --limit to show more.`,
        ]
      : []),
  ].join("\n");
};

/**
 * Oldest first: every `<file>.<n>` beside it, highest first, then the current file. Found on
 * disk, since the server that rotated them may have kept more files than this command's setting.
 */
const rotatedTracePaths = Effect.fn("cli.trace.rotatedPaths")(function* (traceFilePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const basename = path.basename(traceFilePath);
  const entries = yield* fs.readDirectory(path.dirname(traceFilePath)).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed([])
          : Effect.fail(new TraceFileReadError({ traceFilePath, cause })),
    }),
  );
  const backups = entries.flatMap((entry) => {
    const suffix = entry.startsWith(`${basename}.`) ? entry.slice(basename.length + 1) : "";
    const index = Number(suffix);
    return Number.isInteger(index) && index > 0 && String(index) === suffix ? [index] : [];
  });
  return [
    ...backups.sort((a, b) => b - a).map((index) => `${traceFilePath}.${index}`),
    traceFilePath,
  ];
});

/** Whether the file existed. */
const readTraceLines = Effect.fn("cli.trace.readLines")(function* (
  path: string,
  onLine: (line: string) => void,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stream(path).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEachArray((lines) => Effect.sync(() => lines.forEach(onLine))),
    Effect.as(true),
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(false)
          : Effect.fail(new TraceFileReadError({ traceFilePath: path, cause })),
    }),
  );
});

const summaryCommand = Command.make(
  "summary",
  {
    homeDir: homeDirFlag,
    since: Flag.String("since").pipe(
      Flag.withSchema(DurationFromString),
      Flag.withDescription("Only count spans that ended in this window, for example 30m or 2h."),
      Flag.optional,
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withSchema(PositiveInt),
      Flag.withDescription("Number of span names to show, busiest first."),
      Flag.withDefault(25),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const window = Option.isSome(flags.since)
        ? { nowMs: yield* Clock.currentTimeMillis, duration: flags.since.value }
        : undefined;
      const summarizer = makeTraceSpanSummary(window);
      for (const path of yield* rotatedTracePaths(config.traceFilePath)) {
        yield* readTraceLines(path, summarizer.addLine);
      }
      const summary = summarizer.finish();
      yield* Console.log(
        summary.spanCount === 0
          ? `No spans found in ${config.traceFilePath} or its rotated files${window === undefined ? "" : " in that window"}.${summary.skippedLineCount > 0 ? ` ${formatSkippedLines(summary.skippedLineCount)}` : ""}`
          : formatTraceSummary(summary, flags.limit),
      );
    }).pipe(Effect.provide(layerCommandConfig(flags.homeDir))),
).pipe(Command.withDescription("Summarize the server's trace file: counts, rates, and latency."));

export const traceCommand = Command.make("trace").pipe(
  Command.withDescription("Inspect the server's local trace file."),
  Command.withSubcommands([summaryCommand]),
);
