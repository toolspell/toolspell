// Payload budgets for the subscription streams. Adapted from T3 Code (MIT):
// apps/server/src/orchestration-v2/ThreadTransportPerformance.test.ts.
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  JobId,
  JobProgressFrame,
  JobsStreamItem,
  WorkspaceId,
  WorkspacesStreamItem,
} from "@toolspell/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as RpcMessage from "effect/rpc/RpcMessage";

import { Runner, type RunnerUpdate } from "../runners/Runner.ts";
import { layerServicesTest } from "../testkit.ts";
import { EffectWorker } from "./EffectWorker.ts";
import { EventSink } from "./EventSink.ts";
import { JobProgressHub } from "./JobProgressHub.ts";
import { Orchestrator } from "./Orchestrator.ts";
import { Subscriptions } from "./Subscriptions.ts";

// `observed` is pinned, so any change to what crosses the socket is deliberate: update it in the
// commit that changes the wire and say why. `ceiling` (5 to 15 percent above) is the budget;
// raising it needs a reason. Bytes are pre-compression RPC JSON, not a WebSocket capture.
const BUDGETS = {
  // 1.000 jobs with 8 KiB of output each. Every job ships whole, output included.
  jobsSnapshot: { observed: 8_346_105, ceiling: 9_000_000 },
  // Progress is no event: 30 updates while the reader is busy reach it as one frame with the
  // latest value, and the jobs stream carries only the job's state changes.
  liveProgressMessages: { observed: 1, ceiling: 1 },
  liveProgressBytes: { observed: 134, ceiling: 150 },
  // An empty batch, however many events another workspace had.
  foreignResume: { observed: 71, ceiling: 80 },
  // The first page of 200 events with 8 KiB of input each: a page stops at 1 MiB of stored
  // payload, so the client applies it before the rest arrives.
  largeResumePage: { observed: 1_045_906, ceiling: 1_150_000 },
  workspacesSnapshot: { observed: 6_691, ceiling: 7_300 },
};

const assertBudget = (actual: number, budget: { observed: number; ceiling: number }) => {
  assert.strictEqual(actual, budget.observed);
  assert.isAtMost(actual, budget.ceiling);
};

const encodeJobsItem = Schema.encodeSync(Schema.toCodecJson(JobsStreamItem));
const encodeWorkspacesItem = Schema.encodeSync(Schema.toCodecJson(WorkspacesStreamItem));
const encodeProgressFrame = Schema.encodeSync(Schema.toCodecJson(JobProgressFrame));
const utf8 = new TextEncoder();

/**
 * Bytes of one stream item on the socket: the item through its contract's JSON codec, in the
 * `Chunk` message `RpcSerialization.layerJson` writes. The RPC server may batch items that are
 * ready together into one `Chunk`; one item per message is the upper bound measured here.
 */
const chunkBytes = (encoded: unknown) => {
  const message: RpcMessage.ResponseChunkEncoded = {
    _tag: "Chunk",
    requestId: 0,
    values: [encoded],
  };
  return utf8.encode(JSON.stringify(message)).byteLength;
};

const OUTPUT = "x".repeat(8_192);
const workspaceId = WorkspaceId.make("w1");
const otherWorkspaceId = WorkspaceId.make("w2");

const scriptedRunner = (updates: ReadonlyArray<RunnerUpdate>) =>
  Layer.succeed(Runner, { run: () => Stream.fromIterable(updates) });

const createWorkspace = (id: WorkspaceId, name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator;
    yield* orchestrator.dispatch({
      type: "workspace.create",
      commandId: CommandId.make(`c-create-${id}`),
      workspaceId: id,
      name,
    });
  });

const startJob = (id: string, inWorkspace: WorkspaceId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator;
    yield* orchestrator.dispatch({
      type: "job.start",
      commandId: CommandId.make(`c-start-${id}`),
      jobId: JobId.make(id),
      workspaceId: inWorkspace,
      input: "go",
    });
  });

describe("transport budgets", () => {
  it.effect("a jobs snapshot of 1.000 finished jobs", () =>
    Effect.gen(function* () {
      const worker = yield* EffectWorker;
      const subscriptions = yield* Subscriptions;
      yield* createWorkspace(workspaceId, "Main");
      for (let index = 0; index < 1_000; index++) {
        yield* startJob(`job-${String(index).padStart(4, "0")}`, workspaceId);
      }
      yield* worker.drain;
      const [snapshot] = yield* subscriptions
        .jobs(workspaceId, undefined)
        .pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(snapshot?.type === "snapshot" ? snapshot.jobs.length : 0, 1_000);
      assertBudget(chunkBytes(encodeJobsItem(snapshot!)), BUDGETS.jobsSnapshot);
    }).pipe(
      Effect.provide(layerServicesTest(scriptedRunner([{ type: "completed", output: OUTPUT }]))),
    ),
  );

  it.effect("30 progress updates while the reader is busy", () => {
    const reported = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<void>();
    const reportingRunner = Layer.succeed(Runner, {
      run: () =>
        Stream.fromIterable(
          Array.from({ length: 30 }, (_, index): RunnerUpdate => ({
            type: "progress",
            progress: index + 1,
            message: `Step ${index + 1} of 30`,
          })),
        ).pipe(
          Stream.concat(
            Stream.fromEffect(
              Deferred.succeed(reported, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as<RunnerUpdate>({ type: "completed", output: "done" }),
              ),
            ),
          ),
        ),
    });
    return Effect.gen(function* () {
      const worker = yield* EffectWorker;
      const subscriptions = yield* Subscriptions;
      const hub = yield* JobProgressHub;
      yield* createWorkspace(workspaceId, "Main");
      const items = yield* subscriptions
        .jobs(workspaceId, undefined)
        .pipe(Stream.toQueue({ capacity: "unbounded" }));
      yield* Queue.take(items);
      const progress = yield* Stream.toPull(hub.subscribe(workspaceId));
      yield* startJob("job-0000", workspaceId);
      yield* Deferred.await(reported);
      const frames = yield* progress;
      assertBudget(frames.length, BUDGETS.liveProgressMessages);
      assert.deepStrictEqual(
        frames.flatMap((frame) => frame.updates.map((update) => update.progress)),
        [30],
      );
      assertBudget(
        frames.reduce((total, frame) => total + chunkBytes(encodeProgressFrame(frame)), 0),
        BUDGETS.liveProgressBytes,
      );
      yield* Deferred.succeed(finish, undefined);
      yield* worker.drain;
      // queued, started, succeeded
      const live = yield* Queue.takeN(items, 3);
      assert.deepStrictEqual(
        live.flatMap((item) =>
          item.type === "events" ? item.events.map(({ event }) => event.type) : [],
        ),
        ["job.queued", "job.started", "job.succeeded"],
      );
      assert.strictEqual(yield* Queue.size(items), 0);
    }).pipe(Effect.scoped, Effect.provide(layerServicesTest(reportingRunner)));
  });

  it.effect("a jobs resume after 1.000 events of another workspace", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink;
      const subscriptions = yield* Subscriptions;
      yield* createWorkspace(workspaceId, "Main");
      yield* createWorkspace(otherWorkspaceId, "Other");
      const cursor = yield* sink.headSequence;
      // Queued without outbox rows, so the worker leaves them alone.
      yield* sink.commit({
        receipt: Option.none(),
        events: Array.from({ length: 1_000 }, (_, index) => ({
          type: "job.queued" as const,
          jobId: JobId.make(`job-other-${index}`),
          workspaceId: otherWorkspaceId,
          input: OUTPUT,
        })),
        effects: [],
      });
      assert.strictEqual((yield* sink.readAfter(cursor)).events.length, 1_000);
      const [first] = yield* subscriptions
        .jobs(workspaceId, cursor)
        .pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(first, { type: "events", events: [] });
      assertBudget(chunkBytes(encodeJobsItem(first!)), BUDGETS.foreignResume);
    }).pipe(Effect.provide(layerServicesTest(scriptedRunner([])))),
  );

  it.effect("the first page of a jobs resume after 200 large events", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink;
      const subscriptions = yield* Subscriptions;
      yield* createWorkspace(workspaceId, "Main");
      const cursor = yield* sink.headSequence;
      // Queued without outbox rows, so the worker leaves them alone.
      yield* sink.commit({
        receipt: Option.none(),
        events: Array.from({ length: 200 }, (_, index) => ({
          type: "job.queued" as const,
          jobId: JobId.make(`job-${index}`),
          workspaceId,
          input: OUTPUT,
        })),
        effects: [],
      });
      const [first] = yield* subscriptions
        .jobs(workspaceId, cursor)
        .pipe(Stream.take(1), Stream.runCollect);
      assert.isBelow(first?.type === "events" ? first.events.length : 0, 200);
      assertBudget(chunkBytes(encodeJobsItem(first!)), BUDGETS.largeResumePage);
    }).pipe(Effect.provide(layerServicesTest(scriptedRunner([])))),
  );

  it.effect("a workspaces snapshot of 100 workspaces", () =>
    Effect.gen(function* () {
      const subscriptions = yield* Subscriptions;
      for (let index = 0; index < 100; index++) {
        const id = String(index).padStart(3, "0");
        yield* createWorkspace(WorkspaceId.make(`w-${id}`), `Workspace ${id}`);
      }
      const [snapshot] = yield* subscriptions
        .workspaces(undefined)
        .pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(snapshot?.type === "snapshot" ? snapshot.workspaces.length : 0, 100);
      assertBudget(chunkBytes(encodeWorkspacesItem(snapshot!)), BUDGETS.workspacesSnapshot);
    }).pipe(Effect.provide(layerServicesTest(scriptedRunner([])))),
  );
});
