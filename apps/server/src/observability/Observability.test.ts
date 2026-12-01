import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { WS_TICKET_QUERY_PARAM } from "@toolspell/contracts";
import { layerOtlpSerialization, type ClientSpanRecord } from "@toolspell/shared/observability";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ClientTraces from "./ClientTraces.ts";
import * as Observability from "./Observability.ts";

/** An HttpClient that answers `status` and records each request and response, with no network. */
const recordingClient = (status = 200, body: string | null = null) => {
  const requests: Array<{
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: string;
  }> = [];
  const responses: Array<Response> = [];
  const decoder = new TextDecoder();
  const layer = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        requests.push({
          url: url.href,
          headers: { ...request.headers },
          body: request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "",
        });
        const response = new Response(body, { status });
        responses.push(response);
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  return { requests, responses, layer };
};

const ticketUrl = `http://localhost/ws?${WS_TICKET_QUERY_PARAM}=ticket-secret`;

const counter = Metric.counter("toolspell_test_events_total", { incremental: true });

/** Runs a span, a log, and a metric on the server's observability, then shuts it down. */
const runOnce = (observability: Partial<ServerConfig.ObservabilitySettings>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-otlp-" });
    const traceFilePath = path.join(dir, "server.trace.ndjson");
    const client = recordingClient();
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.logWarning("inside").pipe(Effect.withSpan("work"));
        yield* Metric.update(counter, 1);
      }).pipe(
        Effect.provide(
          Observability.layer.pipe(
            Layer.provide(client.layer),
            Layer.provide(
              ServerConfig.layerTest({
                traceFilePath,
                observability: { ...ServerConfig.DEFAULT_OBSERVABILITY, ...observability },
              }),
            ),
          ),
        ),
      ),
    );
    const traced = yield* fs.readFileString(traceFilePath);
    return { requests: client.requests, traced };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("Observability", () => {
  it.effect("writes the trace file and exports nothing by default", () =>
    Effect.gen(function* () {
      const { requests, traced } = yield* runOnce({});
      assert.include(traced, '"name":"work"');
      assert.deepStrictEqual(requests, []);
    }),
  );

  it.effect("exports each signal to its URL, with the headers, when configured", () =>
    Effect.gen(function* () {
      const { requests, traced } = yield* runOnce({
        otlpTracesUrl: Option.some("http://collector.test/v1/traces"),
        otlpMetricsUrl: Option.some("http://collector.test/v1/metrics"),
        otlpLogsUrl: Option.some("http://collector.test/v1/logs"),
        otlpHeaders: Option.some(Redacted.make("x-api-key=k%3D1")),
      });
      // The local file keeps every span either way.
      assert.include(traced, '"name":"work"');
      assert.sameMembers(
        [...new Set(requests.map((request) => request.url))],
        [
          "http://collector.test/v1/traces",
          "http://collector.test/v1/metrics",
          "http://collector.test/v1/logs",
        ],
      );
      for (const request of requests) assert.strictEqual(request.headers["x-api-key"], "k=1");
    }),
  );

  it.effect.each(["http/json", "http/protobuf"] as const)(
    "forwards a client's spans over %s with defaults for what they omit, and no credentials",
    (protocol) =>
      Effect.gen(function* () {
        const client = recordingClient();
        const recorded: Array<ClientSpanRecord> = [];
        const traces = yield* ClientTraces.make(
          (records) => recorded.push(...records),
          Option.some({ url: "http://collector.test/v1/traces", headers: undefined }),
        ).pipe(Effect.provide(Layer.merge(client.layer, layerOtlpSerialization(protocol))));
        yield* traces.ingest({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: "a".repeat(32),
                      spanId: "b".repeat(16),
                      name: "web.connect",
                      startTimeUnixNano: "1000000",
                      endTimeUnixNano: 3_000_000,
                      attributes: [
                        { key: "url.full", value: { stringValue: ticketUrl } },
                        { key: "empty" },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        });
        assert.strictEqual(recorded.length, 1);
        const [request] = client.requests;
        assert.strictEqual(request?.url, "http://collector.test/v1/traces");
        assert.include(request?.body, "web.connect");
        assert.include(request?.body, `${WS_TICKET_QUERY_PARAM}=<redacted>`);
        assert.notInclude(request?.body, "ticket-secret");
      }),
  );

  it.effect.each([
    { status: 200, failed: false },
    { status: 503, failed: true },
  ])("reads the collector's $status answer to the end, so its connection is freed", (row) =>
    Effect.gen(function* () {
      const client = recordingClient(row.status, `{"partialSuccess":{}}`);
      const traces = yield* ClientTraces.make(
        () => {},
        Option.some({ url: "http://collector.test/v1/traces", headers: undefined }),
      ).pipe(Effect.provide(Layer.merge(client.layer, layerOtlpSerialization("http/json"))));
      const exported = yield* Effect.exit(traces.ingest({ resourceSpans: [] }));
      assert.strictEqual(Exit.isFailure(exported), row.failed);
      assert.isTrue(client.responses[0]?.bodyUsed);
    }),
  );

  it.effect("exports nothing when the headers cannot be read", () =>
    Effect.gen(function* () {
      const { requests } = yield* runOnce({
        otlpTracesUrl: Option.some("http://collector.test/v1/traces"),
        otlpHeaders: Option.some(Redacted.make("no-separator")),
      });
      assert.deepStrictEqual(requests, []);
    }),
  );
});
