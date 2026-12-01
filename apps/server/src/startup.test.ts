import { assert, describe, it } from "@effect/vitest";
import { CommandId, JobId, WorkspaceId } from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import { EffectWorker } from "./core/EffectWorker.ts";
import { Orchestrator } from "./core/Orchestrator.ts";
import * as FakeRunner from "./runners/FakeRunner.ts";
import { layerServicesTest } from "./testkit.ts";

const spans: Array<Tracer.NativeSpan> = [];
const tracer = Tracer.make({
  span: (options) => {
    const span = new Tracer.NativeSpan(options);
    spans.push(span);
    return span;
  },
});

const rootOf = (span: Tracer.AnySpan): Tracer.AnySpan => {
  let current = span;
  while (current._tag === "Span" && Option.isSome(current.parent)) current = current.parent.value;
  return current;
};

describe("server startup", () => {
  it.layer(
    layerServicesTest(FakeRunner.layer({ stepDelay: 0 })).pipe(
      Layer.provide(Layer.succeed(Tracer.Tracer)(tracer)),
    ),
  )((it) => {
    it.effect("traces each phase, and work after startup starts traces of its own", () =>
      Effect.gen(function* () {
        const phases = spans
          .filter((span) => span.name.startsWith("server.startup."))
          .map((span) => [span.name, span.attributes.get("startup.phase")]);
        assert.deepStrictEqual(phases.toSorted(), [
          ["server.startup.auth", "auth"],
          ["server.startup.events", "events"],
          ["server.startup.storage", "storage"],
          ["server.startup.worker", "worker"],
        ]);
        // Migrations run inside storage's phase.
        const setup = spans.find((span) => span.name === "Sqlite.setup");
        assert.strictEqual((rootOf(setup!) as Tracer.Span).name, "server.startup.storage");

        const startedAt = spans.length;
        const orchestrator = yield* Orchestrator;
        const worker = yield* EffectWorker;
        yield* orchestrator.dispatch({
          type: "workspace.create",
          commandId: CommandId.make("c-create"),
          workspaceId: WorkspaceId.make("w1"),
          name: "Main",
        });
        yield* orchestrator.dispatch({
          type: "job.start",
          commandId: CommandId.make("c-start"),
          jobId: JobId.make("j1"),
          workspaceId: WorkspaceId.make("w1"),
          input: "go",
        });
        yield* worker.drain;
        const later = spans.slice(startedAt);
        assert.isTrue(later.some((span) => span.name === "EffectWorker.handle"));
        for (const span of later) {
          const root = rootOf(span);
          assert.isFalse(
            root._tag === "Span" && root.name.startsWith("server.startup."),
            `${span.name} joined startup's trace`,
          );
        }
      }),
    );
  });
});
