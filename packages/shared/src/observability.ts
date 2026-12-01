// Adapted from T3 Code (MIT): packages/shared/src/observability.ts.
import { WS_TICKET_QUERY_PARAM } from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Tracer from "effect/Tracer";
import type * as OtlpResource from "effect/observability/OtlpResource";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import type * as OtlpTracer from "effect/observability/OtlpTracer";

import { makeRotatingFileSink, type RotatingFileSinkOptions } from "./logging.ts";

export interface LocalFileTracerOptions extends RotatingFileSinkOptions {
  /** How long ended spans may wait in the buffer before a write. */
  readonly batchWindow: Duration.Input;
  /** Another tracer, such as an OTLP exporter, that sees every span with the same ids. */
  readonly delegate?: Tracer.Tracer | undefined;
}

/** Buffered spans that start a write before the batch window ends. */
const FLUSH_AT = 256;
/** Past this the writer has fallen behind, and new spans are dropped until it catches up. */
const MAX_PENDING = 50_000;
const MAX_ATTRIBUTE_LENGTH = 1_000;

// Socket tickets, pairing tokens, token exchanges, and DPoP proofs stay valid after the request
// that carried them, in URL queries and fragments, form bodies, or headers.
const URL_CREDENTIALS = new RegExp(
  `(^|[?&#"\\s])(${WS_TICKET_QUERY_PARAM}|token|subject_token|access_token|dpop)=[^&#"\\\\\\s]*`,
  "g",
);
const HEADER_CREDENTIALS = /\b(Bearer|DPoP)\s+[\w.~+/=-]+/gi;

/** The text with every credential this server hands out replaced by `<redacted>`. */
export const redactCredentials = (text: string) =>
  text.replace(URL_CREDENTIALS, "$1$2=<redacted>").replace(HEADER_CREDENTIALS, "$1 <redacted>");

/** A cause whose rendering names a credential becomes a defect with the redacted rendering. */
export const redactCauseCredentials = (cause: Cause.Cause<unknown>): Cause.Cause<unknown> => {
  if (cause.reasons.length === 0 || Cause.hasInterruptsOnly(cause)) return cause;
  const pretty = Cause.pretty(cause);
  const redacted = redactCredentials(pretty);
  return redacted === pretty ? cause : Cause.die(new Error(redacted));
};

const redactExitCredentials = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return exit;
  const cause = redactCauseCredentials(exit.cause);
  return cause === exit.cause ? exit : Exit.failCause(cause);
};

// Attribute keys that name a credential, such as `access_token` or
// `http.request.header.authorization`; their whole string value is one.
const CREDENTIAL_KEY = new RegExp(
  `(^|[._-])(${WS_TICKET_QUERY_PARAM}|token|dpop|authorization|cookie|password|secret|api[_-]?key)$`,
  "i",
);
const REDACTED = "<redacted>";

const isCredentialKey = (key: string) => CREDENTIAL_KEY.test(key);

const redactAttribute = (key: string, value: unknown) =>
  typeof value !== "string" ? value : isCredentialKey(key) ? REDACTED : redactCredentials(value);

type SpanOptions = Parameters<Tracer.Tracer["span"]>[0];

class FileSpan implements Tracer.Span {
  readonly _tag = "Span";
  readonly name: string;
  readonly spanId: string;
  readonly traceId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Context.Context<never>;
  readonly links: Array<Tracer.SpanLink>;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;
  status: Tracer.SpanStatus;
  readonly attributes = new Map<string, unknown>();
  readonly events: Array<[name: string, startTime: bigint, attributes: Record<string, unknown>]> =
    [];
  readonly #delegate: Tracer.Span;
  readonly #ended: (span: FileSpan) => void;

  constructor(options: SpanOptions, delegate: Tracer.Span, ended: (span: FileSpan) => void) {
    this.#delegate = delegate;
    this.#ended = ended;
    this.name = delegate.name;
    this.spanId = delegate.spanId;
    this.traceId = delegate.traceId;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = [...options.links];
    this.sampled = delegate.sampled;
    this.kind = delegate.kind;
    this.status = { _tag: "Started", startTime: options.startTime };
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    if (this.status._tag === "Ended") return;
    // The record never holds a success value; dropping it frees the value before the write.
    const traceExit = Exit.isSuccess(exit) ? Exit.void : exit;
    this.status = { _tag: "Ended", startTime: this.status.startTime, endTime, exit: traceExit };
    this.#delegate.end(endTime, redactExitCredentials(traceExit));
    if (this.sampled) this.#ended(this);
  }

  attribute(key: string, value: unknown) {
    const redacted = redactAttribute(key, value);
    this.attributes.set(key, redacted);
    this.#delegate.attribute(key, redacted);
  }

  event(name: string, startTime: bigint, attributes: Record<string, unknown> = {}) {
    const recorded: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(attributes)) {
      recorded[key] = redactAttribute(key, value);
    }
    this.events.push([name, startTime, recorded]);
    this.#delegate.event(name, startTime, recorded);
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>) {
    this.links.push(...links);
    this.#delegate.addLinks(links);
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

const spanRecord = (span: FileSpan) => {
  const { status } = span;
  if (status._tag !== "Ended") return undefined;
  const parentSpanId = Option.getOrUndefined(span.parent)?.spanId;
  return {
    type: "effect-span",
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
};

/** One encoded NDJSON line, or `undefined` for a record whose attributes form a cycle. */
const toLine = (entry: FileSpan | ClientSpanRecord) => {
  const record = entry instanceof FileSpan ? spanRecord(entry) : entry;
  if (record === undefined) return undefined;
  try {
    return encoder.encode(`${redactCredentials(JSON.stringify(record, bigintAsString))}\n`);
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
 * A trace file: every span the tracer ends, and every span `record` gets from elsewhere, as one
 * JSON line. Ending a span only appends it to a buffer; a background fiber serializes and writes
 * batches, rotating by size.
 */
export const makeTraceFile = Effect.fn("observability.makeTraceFile")(function* (
  options: LocalFileTracerOptions,
) {
  const { maxBytes } = options;
  const sink = yield* makeRotatingFileSink(options);

  let pending: Array<FileSpan | ClientSpanRecord> = [];
  let dropped = 0;
  let failing = false;
  const wake = yield* Queue.sliding<void>(1);

  const flush = Effect.gen(function* () {
    const entries = pending;
    const lost = dropped;
    pending = [];
    dropped = 0;
    if (lost > 0) yield* Effect.logWarning("The trace writer fell behind.", { dropped: lost });
    // Each write stays within maxBytes, so no file grows past it.
    let parts: Array<Uint8Array> = [];
    let bytes = 0;
    for (const entry of entries) {
      const line = toLine(entry);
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

  const push = (entry: FileSpan | ClientSpanRecord) => {
    if (pending.length >= MAX_PENDING) {
      dropped++;
      return;
    }
    pending.push(entry);
    if (pending.length === FLUSH_AT) Queue.offerUnsafe(wake, undefined);
  };

  const delegate = options.delegate ?? Tracer.make({ span: (span) => new Tracer.NativeSpan(span) });
  const tracer = Tracer.make({
    span: (spanOptions) => new FileSpan(spanOptions, delegate.span(spanOptions), push),
    ...(delegate.context === undefined ? {} : { context: delegate.context }),
  });

  return {
    tracer,
    /** Appends spans another process sent, such as a client's. */
    record: (records: ReadonlyArray<ClientSpanRecord>) => {
      for (const record of records) push(record);
    },
  };
});

/** A tracer that writes every ended span to `filePath`, as `makeTraceFile` does. */
export const makeLocalFileTracer = (options: LocalFileTracerOptions) =>
  Effect.map(makeTraceFile(options), ({ tracer }) => tracer);

// OTLP export.

export const OtlpProtocol = Schema.Literals(["http/json", "http/protobuf"]);
export type OtlpProtocol = typeof OtlpProtocol.Type;

export const layerOtlpSerialization = (protocol: OtlpProtocol) =>
  protocol === "http/protobuf" ? OtlpSerialization.layerProtobuf : OtlpSerialization.layerJson;

/** `key=value` pairs, comma-separated, with percent-encoded values, as OpenTelemetry writes them. */
export const OtlpHeadersFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.String),
    SchemaTransformation.transformEffect({
      decode: (input) => {
        const headers: Record<string, string> = {};
        for (const pair of input.split(",")) {
          if (pair.trim() === "") continue;
          const separator = pair.indexOf("=");
          const key = separator === -1 ? "" : pair.slice(0, separator).trim();
          // The issue never quotes the input, which holds API keys.
          if (key === "") {
            return Effect.fail(
              new SchemaIssue.InvalidValue({ message: "Expected key=value pairs." }),
            );
          }
          try {
            headers[key] = decodeURIComponent(pair.slice(separator + 1).trim());
          } catch {
            return Effect.fail(
              new SchemaIssue.InvalidValue({
                message: `Header ${JSON.stringify(key)} has a malformed percent-encoded value.`,
              }),
            );
          }
        }
        return Effect.succeed(headers);
      },
      encode: (headers) =>
        Effect.succeed(
          Object.entries(headers)
            .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
            .join(","),
        ),
    }),
  ),
);

// Client spans, as an OTLP/HTTP JSON exporter posts them.

const OtlpKeyValue = Schema.Struct({ key: Schema.String, value: Schema.optional(Schema.Unknown) });
const OtlpAttributes = Schema.optional(Schema.Array(OtlpKeyValue));
const UnixNano = Schema.Union([Schema.String, Schema.Finite]);

export const OtlpTraceData = Schema.Struct({
  resourceSpans: Schema.optional(
    Schema.Array(
      Schema.Struct({
        resource: Schema.optional(Schema.Struct({ attributes: OtlpAttributes })),
        scopeSpans: Schema.optional(
          Schema.Array(
            Schema.Struct({
              scope: Schema.optional(
                Schema.Struct({
                  name: Schema.optional(Schema.String),
                  version: Schema.optional(Schema.String),
                }),
              ),
              spans: Schema.optional(
                Schema.Array(
                  Schema.Struct({
                    traceId: Schema.String,
                    spanId: Schema.String,
                    parentSpanId: Schema.optional(Schema.String),
                    name: Schema.String,
                    kind: Schema.optional(Schema.Finite),
                    startTimeUnixNano: UnixNano,
                    endTimeUnixNano: UnixNano,
                    attributes: OtlpAttributes,
                    events: Schema.optional(
                      Schema.Array(
                        Schema.Struct({
                          name: Schema.String,
                          timeUnixNano: UnixNano,
                          attributes: OtlpAttributes,
                        }),
                      ),
                    ),
                    links: Schema.optional(
                      Schema.Array(
                        Schema.Struct({
                          traceId: Schema.String,
                          spanId: Schema.String,
                          attributes: OtlpAttributes,
                        }),
                      ),
                    ),
                    status: Schema.optional(
                      Schema.Struct({
                        code: Schema.optional(Schema.Finite),
                        message: Schema.optional(Schema.String),
                      }),
                    ),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});
export type OtlpTraceData = typeof OtlpTraceData.Type;

export interface ClientSpanRecord {
  readonly type: "otlp-span";
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly kind: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly durationMs: number;
  readonly attributes: Record<string, unknown>;
  readonly resourceAttributes: Record<string, unknown>;
  readonly scope: { readonly name?: string | undefined; readonly version?: string | undefined };
  readonly events: ReadonlyArray<{
    readonly name: string;
    readonly timeUnixNano: string;
    readonly attributes: Record<string, unknown>;
  }>;
  readonly links: ReadonlyArray<{ readonly traceId: string; readonly spanId: string }>;
  readonly status: { readonly code: number; readonly message?: string | undefined };
}

const SPAN_KINDS = ["unspecified", "internal", "server", "client", "producer", "consumer"];
// An attribute nests at most this deep; a client cannot make the writer recurse without end.
const MAX_VALUE_DEPTH = 8;

// Other strings stay for the whole-line redaction when the record is written.
const redactKeyed = (key: string, value: unknown) =>
  typeof value === "string" && isCredentialKey(key) ? REDACTED : value;

const anyValue = (value: unknown, depth: number): unknown => {
  if (typeof value !== "object" || value === null || depth > MAX_VALUE_DEPTH) return null;
  const any = value as Record<string, unknown>;
  if ("stringValue" in any) return any.stringValue;
  if ("boolValue" in any) return any.boolValue;
  if ("intValue" in any) return any.intValue;
  if ("doubleValue" in any) return any.doubleValue;
  const list = (field: unknown) =>
    typeof field === "object" &&
    field !== null &&
    Array.isArray((field as { values?: unknown }).values)
      ? (field as { values: ReadonlyArray<unknown> }).values
      : [];
  if ("arrayValue" in any) return list(any.arrayValue).map((entry) => anyValue(entry, depth + 1));
  if ("kvlistValue" in any) {
    return Object.fromEntries(
      list(any.kvlistValue).flatMap((entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { key?: unknown }).key === "string"
          ? [
              [
                (entry as { key: string }).key,
                redactKeyed(
                  (entry as { key: string }).key,
                  anyValue((entry as { value?: unknown }).value, depth + 1),
                ),
              ],
            ]
          : [],
      ),
    );
  }
  return null;
};

const attributesOf = (attributes: ReadonlyArray<typeof OtlpKeyValue.Type> | undefined) =>
  clamp(
    (attributes ?? []).map(
      ({ key, value }) => [key, redactKeyed(key, anyValue(value, 0))] as const,
    ),
  );

const nanos = (value: string | number) => {
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
};

/** Trace file records of a decoded OTLP batch. */
export const clientSpanRecords = (data: OtlpTraceData): ReadonlyArray<ClientSpanRecord> =>
  (data.resourceSpans ?? []).flatMap((resourceSpan) => {
    const resourceAttributes = attributesOf(resourceSpan.resource?.attributes);
    return (resourceSpan.scopeSpans ?? []).flatMap((scopeSpan) =>
      (scopeSpan.spans ?? []).map((span): ClientSpanRecord => ({
        type: "otlp-span",
        name: span.name,
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId || undefined,
        kind: SPAN_KINDS[span.kind ?? 1] ?? "internal",
        startTimeUnixNano: String(span.startTimeUnixNano),
        endTimeUnixNano: String(span.endTimeUnixNano),
        durationMs: Number(nanos(span.endTimeUnixNano) - nanos(span.startTimeUnixNano)) / 1_000_000,
        attributes: attributesOf(span.attributes),
        resourceAttributes,
        scope: { name: scopeSpan.scope?.name, version: scopeSpan.scope?.version },
        events: (span.events ?? []).map((event) => ({
          name: event.name,
          timeUnixNano: String(event.timeUnixNano),
          attributes: attributesOf(event.attributes),
        })),
        links: (span.links ?? []).map(({ traceId, spanId }) => ({ traceId, spanId })),
        status: { code: span.status?.code ?? 0, message: span.status?.message },
      })),
    );
  });

const otlpString = (value: unknown) =>
  typeof value === "string" ? { stringValue: redactCredentials(value) } : undefined;

// What the protobuf writer can encode without throwing; anything else becomes an empty value.
const otlpAnyValue = (value: unknown, depth: number): OtlpResource.AnyValue => {
  if (typeof value !== "object" || value === null || depth > MAX_VALUE_DEPTH) return {};
  const any = value as Record<string, unknown>;
  const list = (field: unknown): ReadonlyArray<unknown> => {
    const values = (field as { values?: unknown } | null | undefined)?.values;
    return Array.isArray(values) ? values : [];
  };
  if ("stringValue" in any) return otlpString(any.stringValue) ?? {};
  if (typeof any.boolValue === "boolean") return { boolValue: any.boolValue };
  if (Number.isSafeInteger(any.intValue)) return { intValue: any.intValue as number };
  if (typeof any.intValue === "string" && /^-?\d{1,19}$/.test(any.intValue)) {
    return { intValue: any.intValue };
  }
  if (typeof any.doubleValue === "number") return { doubleValue: any.doubleValue };
  if ("arrayValue" in any) {
    return {
      arrayValue: { values: list(any.arrayValue).map((entry) => otlpAnyValue(entry, depth + 1)) },
    };
  }
  if ("kvlistValue" in any) {
    return { kvlistValue: { values: otlpKeyValues(list(any.kvlistValue), depth + 1) } };
  }
  return {};
};

const otlpKeyValues = (
  entries: ReadonlyArray<unknown> | undefined,
  depth = 0,
): Array<OtlpResource.KeyValue> =>
  (entries ?? []).flatMap((entry) => {
    const key = (entry as { key?: unknown } | null | undefined)?.key;
    if (typeof key !== "string") return [];
    const value = otlpAnyValue((entry as { value?: unknown }).value, depth);
    return [
      {
        key,
        value: "stringValue" in value && isCredentialKey(key) ? { stringValue: REDACTED } : value,
      },
    ];
  });

const otlpNanos = (value: string | number) => String(nanos(value));

/**
 * A decoded client batch as the OTLP serializers expect it: every field the protobuf writer reads
 * present, and every string value without the credentials this server hands out.
 */
export const clientTraceData = (data: OtlpTraceData): OtlpTracer.TraceData => ({
  resourceSpans: (data.resourceSpans ?? []).map((resourceSpan) => ({
    resource: {
      attributes: otlpKeyValues(resourceSpan.resource?.attributes),
      droppedAttributesCount: 0,
    },
    scopeSpans: (resourceSpan.scopeSpans ?? []).map((scopeSpan) => ({
      scope: {
        name: redactCredentials(scopeSpan.scope?.name ?? ""),
        ...(scopeSpan.scope?.version === undefined
          ? {}
          : { version: redactCredentials(scopeSpan.scope.version) }),
      },
      spans: (scopeSpan.spans ?? []).map((span) => ({
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId || undefined,
        name: redactCredentials(span.name),
        kind: Number.isSafeInteger(span.kind) ? span.kind! : 1,
        startTimeUnixNano: otlpNanos(span.startTimeUnixNano),
        endTimeUnixNano: otlpNanos(span.endTimeUnixNano),
        attributes: otlpKeyValues(span.attributes),
        droppedAttributesCount: 0,
        events: (span.events ?? []).map((event) => ({
          name: redactCredentials(event.name),
          timeUnixNano: otlpNanos(event.timeUnixNano),
          attributes: otlpKeyValues(event.attributes),
          droppedAttributesCount: 0,
        })),
        droppedEventsCount: 0,
        links: (span.links ?? []).map((link) => ({
          traceId: link.traceId,
          spanId: link.spanId,
          attributes: otlpKeyValues(link.attributes),
          droppedAttributesCount: 0,
        })),
        droppedLinksCount: 0,
        status: {
          code: span.status?.code === 1 || span.status?.code === 2 ? span.status.code : 0,
          ...(span.status?.message === undefined
            ? {}
            : { message: redactCredentials(span.status.message) }),
        },
      })),
    })),
  })),
});
