// Adapted from T3 Code (MIT): packages/shared/src/observability.ts.
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";

import { makeRotatingFileSink, type RotatingFileSinkOptions } from "./logging.ts";

export interface LocalFileTracerOptions extends RotatingFileSinkOptions {
  /** How long ended spans may wait in the buffer before a write. */
  readonly batchWindow: Duration.Input;
}

/** Buffered spans that start a write before the batch window ends. */
const FLUSH_AT = 256;
/** Past this the writer has fallen behind, and new spans are dropped until it catches up. */
const MAX_PENDING = 50_000;
const MAX_ATTRIBUTE_LENGTH = 1_000;

class FileSpan extends Tracer.NativeSpan {
  readonly #ended: (span: FileSpan) => void;

  constructor(
    options: ConstructorParameters<typeof Tracer.NativeSpan>[0],
    ended: (span: FileSpan) => void,
  ) {
    super(options);
    this.#ended = ended;
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    if (this.status._tag === "Ended") return;
    // The record never holds a success value; dropping it frees the value before the write.
    super.end(endTime, Exit.isSuccess(exit) ? Exit.void : exit);
    if (this.sampled) this.#ended(this);
  }
}

const clamp = (attributes: Iterable<readonly [string, unknown]>) => {
  const record: Record<string, unknown> = {};
  for (const [key, value] of attributes) {
    record[key] =
      typeof value === "string" && value.length > MAX_ATTRIBUTE_LENGTH
        ? `${value.slice(0, MAX_ATTRIBUTE_LENGTH)}...[truncated]`
        : value;
  }
  return record;
};

const bigintAsString = (_key: string, value: unknown) =>
  typeof value === "bigint" ? String(value) : value;

const encoder = new TextEncoder();

/** One encoded NDJSON line, or `undefined` for a span whose attributes form a cycle. */
const toLine = (span: FileSpan) => {
  const { status } = span;
  if (status._tag !== "Ended") return undefined;
  const parentSpanId = Option.getOrUndefined(span.parent)?.spanId;
  const record = {
    name: span.name,
    traceId: span.traceId,
    spanId: span.spanId,
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    kind: span.kind,
    startTimeUnixNano: String(status.startTime),
    endTimeUnixNano: String(status.endTime),
    durationMs: Number(status.endTime - status.startTime) / 1_000_000,
    attributes: clamp(span.attributes),
    events: span.events.map(([name, time, attributes]) => ({
      name,
      timeUnixNano: String(time),
      attributes: clamp(Object.entries(attributes)),
    })),
    links: span.links.map((link) => ({ traceId: link.span.traceId, spanId: link.span.spanId })),
    exit: Exit.isSuccess(status.exit)
      ? { _tag: "Success" }
      : Cause.hasInterruptsOnly(status.exit.cause)
        ? { _tag: "Interrupted" }
        : { _tag: "Failure", cause: Cause.pretty(status.exit.cause) },
  };
  try {
    return encoder.encode(`${JSON.stringify(record, bigintAsString)}\n`);
  } catch {
    return undefined;
  }
};

const concat = (parts: ReadonlyArray<Uint8Array>, byteLength: number) => {
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
};

/**
 * A tracer that writes every ended span to `filePath` as one JSON line. Ending a span only
 * appends it to a buffer; a background fiber serializes and writes batches, rotating by size.
 */
export const makeLocalFileTracer = Effect.fn("observability.makeLocalFileTracer")(function* (
  options: LocalFileTracerOptions,
) {
  const { maxBytes } = options;
  const sink = yield* makeRotatingFileSink(options);

  let pending: Array<FileSpan> = [];
  let dropped = 0;
  let failing = false;
  const wake = yield* Queue.sliding<void>(1);

  const flush = Effect.gen(function* () {
    const spans = pending;
    const lost = dropped;
    pending = [];
    dropped = 0;
    if (lost > 0) yield* Effect.logWarning("The trace writer fell behind.", { dropped: lost });
    // Each write stays within maxBytes, so no file grows past it.
    let parts: Array<Uint8Array> = [];
    let bytes = 0;
    for (const span of spans) {
      const line = toLine(span);
      if (line === undefined || line.byteLength > maxBytes) continue;
      if (bytes + line.byteLength > maxBytes) {
        yield* sink.write(concat(parts, bytes));
        parts = [];
        bytes = 0;
      }
      parts.push(line);
      bytes += line.byteLength;
    }
    if (bytes > 0) yield* sink.write(concat(parts, bytes));
    failing = false;
  }).pipe(
    Effect.catchTags({
      RotatingFileSinkError: (cause) => {
        if (failing) return Effect.void;
        failing = true;
        return Effect.logWarning("Could not write the trace file; dropping spans.", cause);
      },
    }),
    // The writer's own file operations must not feed spans back into the buffer.
    Effect.withTracerEnabled(false),
    // An interrupted write may still land; finish it before the next one or the final flush.
    Effect.uninterruptible,
  );

  yield* Effect.addFinalizer(() => flush);
  yield* Queue.take(wake).pipe(
    Effect.timeoutOption(options.batchWindow),
    Effect.andThen(flush),
    Effect.forever,
    Effect.forkScoped,
  );

  return Tracer.make({
    span: (spanOptions) =>
      new FileSpan(spanOptions, (span) => {
        if (pending.length >= MAX_PENDING) {
          dropped++;
          return;
        }
        pending.push(span);
        if (pending.length === FLUSH_AT) Queue.offerUnsafe(wake, undefined);
      }),
  });
});
