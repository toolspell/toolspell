// Adapted from T3 Code (MIT): apps/server/src/observability/BrowserTraceCollector.ts and the
// traces proxy route in apps/server/src/http.ts.
import {
  clientSpanRecords,
  clientTraceData,
  type ClientSpanRecord,
  type OtlpTraceData,
} from "@toolspell/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";

export class ClientTraceExportError extends Schema.TaggedError<ClientTraceExportError>()(
  "ClientTraceExportError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not forward client spans to the OTLP collector.";
  }
}

/** Without a trace file, such as in tests, client spans are dropped. */
export class ClientTraces extends Context.Reference<{
  /** Writes a client's spans to the trace file, and passes them on to the OTLP collector. */
  readonly ingest: (data: OtlpTraceData) => Effect.Effect<void, ClientTraceExportError>;
}>("toolspell/observability/ClientTraces", {
  defaultValue: () => ({ ingest: () => Effect.void }),
}) {}

export interface ClientTraceExport {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>> | undefined;
}

/** Spans go to `record`, and to `exportTo` when the server exports its own. */
export const make = Effect.fn("ClientTraces.make")(function* (
  record: (records: ReadonlyArray<ClientSpanRecord>) => void,
  exportTo: Option.Option<ClientTraceExport>,
) {
  // An unread body holds the collector's connection; Effect's own OTLP exporter reads it too.
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.tap((response) => Effect.ignore(response.arrayBuffer)),
    HttpClient.filterStatusOk,
  );
  const serialization = yield* OtlpSerialization.OtlpSerialization;
  const forward = (data: OtlpTraceData) =>
    Option.match(exportTo, {
      onNone: () => Effect.void,
      onSome: ({ url, headers }) =>
        http
          .post(url, {
            body: serialization.traces(clientTraceData(data)),
            ...(headers === undefined ? {} : { headers }),
          })
          .pipe(
            Effect.mapError((cause) => new ClientTraceExportError({ cause })),
            Effect.asVoid,
          ),
    });
  return ClientTraces.of({
    ingest: Effect.fn("ClientTraces.ingest")(function* (data) {
      record(clientSpanRecords(data));
      yield* forward(data);
    }),
  });
});
