import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { WS_TICKET_QUERY_PARAM } from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import * as Tracer from "effect/Tracer";

import {
  clientSpanRecords,
  clientTraceData,
  makeLocalFileTracer,
  makeTraceFile,
} from "./observability.ts";
import { redactCauseCredentials } from "./redaction.ts";

describe("local file tracer", () => {
  it.effect("rotates by size, keeps every file within the limit, and drops the oldest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-trace-" });
      const filePath = path.join(dir, "logs", "server.trace.ndjson");
      const maxBytes = 2_000;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const tracer = yield* makeLocalFileTracer({
            filePath,
            maxBytes,
            maxFiles: 2,
            batchWindow: "1 hour",
          });
          yield* Effect.forEach(
            Array.from({ length: 100 }, (_, index) => index),
            (index) => Effect.void.pipe(Effect.withSpan(`span-${index}`)),
            { discard: true },
          ).pipe(Effect.withTracer(tracer));
        }),
      );

      const files = (yield* fs.readDirectory(path.dirname(filePath))).toSorted();
      assert.deepStrictEqual(files, [
        "server.trace.ndjson",
        "server.trace.ndjson.1",
        "server.trace.ndjson.2",
      ]);
      for (const file of files) {
        const info = yield* fs.stat(path.join(path.dirname(filePath), file));
        assert.isAtMost(Number(info.size), maxBytes, file);
      }
      const newest = (yield* fs.readFileString(filePath))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepInclude(newest.at(-1), { name: "span-99", exit: { _tag: "Success" } });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never writes or delegates a credential a failure, a log, or an attribute carries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-trace-" });
        const filePath = path.join(dir, "server.trace.ndjson");
        const url = `http://localhost/ws?${WS_TICKET_QUERY_PARAM}=ticket-secret&protocol=1`;
        const delegated: Array<Tracer.NativeSpan> = [];
        const delegate = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            delegated.push(span);
            return span;
          },
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const tracer = yield* makeLocalFileTracer({
              filePath,
              maxBytes: 1_000_000,
              maxFiles: 1,
              batchWindow: "1 hour",
              delegate,
            });
            yield* Effect.logWarning("upgrade failed", Cause.fail(new Error(`GET ${url}`))).pipe(
              Effect.andThen(Effect.annotateCurrentSpan("url.full", url)),
              Effect.andThen(Effect.annotateCurrentSpan("access_token", "attribute-secret")),
              Effect.andThen(Effect.annotateCurrentSpan("token_count", "12")),
              Effect.andThen(
                Effect.die(new Error(`authorization: Bearer bearer-secret for ${url}`)),
              ),
              Effect.withSpan("upgrade"),
              Effect.exit,
              Effect.withTracer(tracer),
            );
          }),
        );
        const written = yield* fs.readFileString(filePath);
        assert.include(written, `${WS_TICKET_QUERY_PARAM}=<redacted>`);
        assert.include(written, "Bearer <redacted>");
        assert.notInclude(written, "ticket-secret");
        assert.notInclude(written, "bearer-secret");
        assert.notInclude(written, "attribute-secret");
        assert.include(written, `"token_count":"12"`);
        // What the delegate, such as an OTLP exporter, sends on.
        const [span] = delegated;
        assert.include(
          String(span?.attributes.get("url.full")),
          `${WS_TICKET_QUERY_PARAM}=<redacted>`,
        );
        assert.strictEqual(span?.attributes.get("access_token"), "<redacted>");
        const sent = JSON.stringify(span?.events, (_key, value: unknown) =>
          typeof value === "bigint" ? String(value) : value,
        );
        assert.notInclude(sent, "ticket-secret");
        assert.notInclude(sent, "bearer-secret");

        // Auth schemes are case-insensitive.
        const cause = redactCauseCredentials(
          Cause.fail(new Error(`pair#token=pair-secret bearer lower-secret DPOP upper-secret`)),
        );
        assert.notInclude(Cause.pretty(cause), "pair-secret");
        assert.notInclude(Cause.pretty(cause), "lower-secret");
        assert.notInclude(Cause.pretty(cause), "upper-secret");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("keeps credentials a client span carries out of its trace record and collector export", () => {
    const secret = { stringValue: "client-secret" };
    const batch = {
      resourceSpans: [
        {
          resource: { attributes: [{ key: "http.request.header.authorization", value: secret }] },
          scopeSpans: [
            {
              scope: { name: "Bearer scope-secret", version: "token=version-secret" },
              spans: [
                {
                  traceId: "a".repeat(32),
                  spanId: "b".repeat(16),
                  name: "web.render",
                  kind: 1,
                  startTimeUnixNano: "1000000",
                  endTimeUnixNano: "3000000",
                  attributes: [
                    { key: "access_token", value: secret },
                    {
                      key: "nested",
                      value: { kvlistValue: { values: [{ key: "token", value: secret }] } },
                    },
                    { key: "token_count", value: { stringValue: "12" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const exported = JSON.stringify(clientTraceData(batch));
    for (const leaked of ["client-secret", "scope-secret", "version-secret"]) {
      assert.notInclude(exported, leaked);
    }
    assert.include(exported, `{"key":"token_count","value":{"stringValue":"12"}}`);
    // The trace file redacts credential-shaped text in the whole line; a value under a
    // credential's key has no such shape.
    const [record] = clientSpanRecords(batch);
    assert.deepStrictEqual(record?.attributes, {
      access_token: "<redacted>",
      nested: { token: "<redacted>" },
      token_count: "12",
    });
    assert.deepStrictEqual(record?.resourceAttributes, {
      "http.request.header.authorization": "<redacted>",
    });
  });

  it.effect("hands every span to a delegate under the same ids, and appends client spans", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-trace-" });
      const filePath = path.join(dir, "server.trace.ndjson");
      const delegated: Array<Tracer.NativeSpan> = [];
      const delegate = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          delegated.push(span);
          return span;
        },
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const traceFile = yield* makeTraceFile({
            filePath,
            maxBytes: 1_000_000,
            maxFiles: 1,
            batchWindow: "1 hour",
            delegate,
          });
          yield* Effect.void.pipe(
            Effect.withSpan("server-side"),
            Effect.withTracer(traceFile.tracer),
          );
          traceFile.record(
            clientSpanRecords({
              resourceSpans: [
                {
                  resource: {
                    attributes: [{ key: "service.name", value: { stringValue: "toolspell-web" } }],
                  },
                  scopeSpans: [
                    {
                      scope: { name: "effect" },
                      spans: [
                        {
                          traceId: "a".repeat(32),
                          spanId: "b".repeat(16),
                          name: "web.render",
                          kind: 1,
                          startTimeUnixNano: "1000000",
                          endTimeUnixNano: "3000000",
                          attributes: [{ key: "route", value: { stringValue: "/" } }],
                          status: { code: 2, message: "boom" },
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          );
        }),
      );
      const lines = (yield* fs.readFileString(filePath))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const [server, client] = lines;
      assert.strictEqual(delegated.length, 1);
      assert.deepInclude(server, {
        type: "effect-span",
        name: "server-side",
        spanId: delegated[0]!.spanId,
        traceId: delegated[0]!.traceId,
      });
      assert.strictEqual(delegated[0]!.status._tag, "Ended");
      assert.deepInclude(client, {
        type: "otlp-span",
        name: "web.render",
        kind: "internal",
        durationMs: 2,
        attributes: { route: "/" },
        resourceAttributes: { "service.name": "toolspell-web" },
        status: { code: 2, message: "boom" },
      });
      assert.isUndefined(client.parentSpanId);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
