// Adapted from T3 Code (MIT): apps/server/src/observability/Observability.ts.
import {
  layerOtlpSerialization,
  makeTraceFile,
  OtlpHeadersFromString,
} from "@toolspell/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { HttpClient } from "effect/http";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpLogger from "effect/observability/OtlpLogger";
import * as OtlpMetrics from "effect/observability/OtlpMetrics";
import * as OtlpTracer from "effect/observability/OtlpTracer";

import { ServerConfig } from "../config.ts";
import * as ClientTraces from "./ClientTraces.ts";
import * as ServerLogger from "./ServerLogger.ts";

const decodeHeaders = Schema.decodeUnknownOption(OtlpHeadersFromString);

// Some collectors take their API key in the query, so a log names the endpoint without it.
const endpointOf = (url: Option.Option<string>) =>
  Option.getOrUndefined(
    Option.map(url, (href) => {
      const parsed = new URL(href);
      return `${parsed.origin}${parsed.pathname}`;
    }),
  );

/**
 * The server's tracer, loggers and metrics: spans to the local trace file, logs to the console,
 * and each signal to an OTLP collector when its URL is set. Also the client span collector, which
 * writes to the same file. Requires an `HttpClient` for the exports.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const settings = config.observability;
    const headers = Option.map(settings.otlpHeaders, (raw) => decodeHeaders(Redacted.value(raw)));
    // Headers carry the collector's API key; without valid ones every export would be refused.
    const invalidHeaders = Option.exists(headers, Option.isNone);
    const exportHeaders = Option.getOrUndefined(Option.flatten(headers));
    const exported = (url: Option.Option<string>) => (invalidHeaders ? Option.none() : url);
    const tracesUrl = exported(settings.otlpTracesUrl);
    const metricsUrl = exported(settings.otlpMetricsUrl);
    const logsUrl = exported(settings.otlpLogsUrl);
    const exporting =
      Option.isSome(tracesUrl) || Option.isSome(metricsUrl) || Option.isSome(logsUrl);
    const signal = (url: string) => ({
      url,
      exportInterval: settings.otlpExportInterval,
      ...(exportHeaders === undefined ? {} : { headers: exportHeaders }),
      resource: {
        serviceName: "toolspell-server",
        serviceVersion: config.version,
        attributes: {
          "process.pid": process.pid,
          "process.runtime.name": "nodejs",
          "process.runtime.version": process.versions.node,
        },
      },
    });
    const layerExport = Layer.mergeAll(
      layerOtlpSerialization(settings.otlpProtocol),
      OtlpExporter.layerFlusher,
      // An exported request would be a span to export, and so on.
      Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
    );

    const layerTracing = Layer.effectContext(
      Effect.gen(function* () {
        const delegate = Option.isSome(tracesUrl)
          ? yield* OtlpTracer.make(signal(tracesUrl.value))
          : undefined;
        const traceFile = yield* makeTraceFile({
          filePath: config.traceFilePath,
          maxBytes: settings.traceMaxBytes,
          maxFiles: settings.traceMaxFiles,
          batchWindow: settings.traceBatchWindow,
          delegate,
        });
        const clientTraces = yield* ClientTraces.make(
          traceFile.record,
          Option.map(tracesUrl, (url) => ({ url, headers: exportHeaders })),
        );
        return Context.make(Tracer.Tracer, traceFile.tracer).pipe(
          Context.add(ClientTraces.ClientTraces, clientTraces),
        );
      }),
    );

    const layerLogging = Layer.unwrap(
      Effect.gen(function* () {
        const otlpLogger = Option.isSome(logsUrl)
          ? yield* OtlpLogger.make(signal(logsUrl.value))
          : undefined;
        return ServerLogger.layer({ logLevel: settings.logLevel, otlpLogger });
      }),
    );

    const layerMetrics = Option.isSome(metricsUrl)
      ? OtlpMetrics.layer(signal(metricsUrl.value))
      : Layer.empty;

    const layerWarnings = Layer.effectDiscard(
      Effect.gen(function* () {
        if (invalidHeaders) {
          yield* Effect.logWarning(
            "TOOLSPELL_OTLP_HEADERS is not a list of key=value pairs with percent-encoded values, so nothing is exported.",
          );
        }
        if (!exporting) return;
        yield* Effect.logInfo("Exporting telemetry over OTLP.", {
          traces: endpointOf(tracesUrl),
          metrics: endpointOf(metricsUrl),
          logs: endpointOf(logsUrl),
        });
      }),
    );

    return layerWarnings.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerTracing,
          layerLogging,
          layerMetrics,
          Layer.succeed(Tracer.MinimumTraceLevel, settings.traceMinLevel),
        ),
      ),
      Layer.provide(layerExport),
    );
  }),
);
