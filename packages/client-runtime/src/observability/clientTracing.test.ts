import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import * as Connection from "../connection/layer.ts";
import { makeToolspellAtoms } from "../state/atoms.ts";
import { makeFakeEnvironment, type FakeEnvironment } from "../testing/fakeEnvironment.ts";
import * as ClientTracing from "./clientTracing.ts";

const RESOURCE = {
  serviceName: "toolspell-test",
  serviceVersion: "1.2.3",
  attributes: { "toolspell.client.surface": "web" },
};

/** The client's atoms with its tracer, against `environment`, on the test's clock. */
const connect = Effect.fn("test.connect")(function* (environment: FakeEnvironment) {
  const clock = yield* Clock.Clock;
  const runtime = Atom.runtime(
    Connection.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(environment.layer, ClientTracing.layer, Layer.succeed(Clock.Clock, clock)),
      ),
    ),
  );
  const atoms = makeToolspellAtoms(runtime);
  const tracing = ClientTracing.makeClientTracingAtom(runtime, atoms, {
    resource: RESOURCE,
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  yield* AtomRegistry.mount(registry, tracing);
  const tracingOn = (on: boolean) =>
    AtomRegistry.toStream(registry, tracing).pipe(
      Stream.filter((result) => AsyncResult.isSuccess(result) && result.value === on),
      Stream.runHead,
    );
  yield* tracingOn(true);
  const span = (name: string, attributes: Record<string, unknown> = {}) =>
    AtomRegistry.getResult(
      registry,
      runtime.atom(Effect.void.pipe(Effect.withSpan(name, { attributes }))),
    );
  return { atoms, registry, span, tracingOn };
});

/** Waits for the next export to carry the span that matches. */
const exported = (
  environment: FakeEnvironment,
  matches: Parameters<FakeEnvironment["exportedSpan"]>[0],
) => {
  const span = environment.exportedSpan(matches);
  return TestClock.adjust("1 second").pipe(Effect.andThen(Effect.promise(() => span)));
};

describe("client spans", () => {
  it.effect.each([
    { credential: "cookie", authorization: undefined },
    { credential: "bearer", authorization: "Bearer" },
  ] as const)("reach the server with the $credential credential, joined to its traces", (row) =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment({ credential: row.credential });
      const client = yield* connect(environment);

      yield* client.span("test.operation");
      const operation = yield* exported(environment, (span) => span.name === "test.operation");
      assert.strictEqual(operation.authorization?.split(" ")[0], row.authorization);
      assert.deepStrictEqual(operation.resource["service.name"], "toolspell-test");
      assert.deepStrictEqual(operation.resource["toolspell.client.surface"], "web");

      // The next connect's HTTP calls carry their span in `traceparent`, which the server parents
      // its own spans to.
      const before = environment.record.traceparents.length;
      environment.dropConnections();
      yield* AtomRegistry.toStream(client.registry, client.atoms.connectionAtom).pipe(
        Stream.filter((status) => status === "reconnecting"),
        Stream.runHead,
      );
      yield* TestClock.adjust("1 second");
      yield* AtomRegistry.toStream(client.registry, client.atoms.connectionAtom).pipe(
        Stream.filter((status) => status === "connected"),
        Stream.runHead,
      );
      const traceparent = environment.record.traceparents.at(-1);
      assert.isAbove(environment.record.traceparents.length, before);
      const [, traceId, spanId] = traceparent?.split("-") ?? [];
      const request = yield* exported(environment, (span) => span.spanId === spanId);
      assert.strictEqual(request.traceId, traceId);
      assert.isString(request.attributes["http.request.method"]);
    }).pipe(Effect.scoped),
  );

  it.effect("carry no credential and no query string", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);

      yield* client.span("test.secret", {
        "url.full": "http://toolspell.test/ws?ticket=ticket-secret#token=fragment-secret",
        "url.query": "ticket=ticket-secret",
        "error.detail": "refused Bearer header.payload.signature at /pair?token=pairing-secret",
      });
      const span = yield* exported(environment, (candidate) => candidate.name === "test.secret");
      assert.deepStrictEqual(span.attributes, {
        "url.full": "http://toolspell.test/ws",
        "error.detail": "refused Bearer <redacted> at /pair?token=<redacted>",
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each([401, 403] as const)(
    "stop after the server refuses them with %s, without asking again",
    (status) =>
      Effect.gen(function* () {
        const environment = makeFakeEnvironment();
        const client = yield* connect(environment);
        environment.refuseTraces(status);

        yield* client.span("test.refused");
        yield* TestClock.adjust("1 second");
        yield* client.tracingOn(false);
        const refused = environment.record.traceExports;

        // Past the exporter's own pause after a failure, which would ask again.
        for (const minute of [1, 2, 3]) {
          yield* client.span(`test.after-${minute}`);
          yield* TestClock.adjust("1 minute");
        }
        assert.strictEqual(environment.record.traceExports, refused);
      }).pipe(Effect.scoped),
  );

  it.effect("start again for a session that replaces a refused one with the same scopes", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      environment.refuseTraces(401);
      yield* client.span("test.refused");
      yield* TestClock.adjust("1 second");
      yield* client.tracingOn(false);

      environment.pairInAnotherTab();
      environment.dropConnections();
      yield* TestClock.adjust("1 second");
      yield* client.tracingOn(true);
      yield* client.span("test.replaced");
      yield* exported(environment, (span) => span.name === "test.replaced");
    }).pipe(Effect.scoped),
  );
});
