import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventSequence,
  JobId,
  OutboxRetryRefusedError,
  WorkspaceId,
  type ClientCommand,
  type DomainEvent,
  type JobsStreamItem,
} from "@toolspell/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { Runner, RunnerError, type RunnerUpdate } from "../runners/Runner.ts";
import { layerServicesTest } from "../testkit.ts";
import {
  EffectOutbox,
  layer as effectOutboxLayer,
  type EffectOutboxShape,
} from "./EffectOutbox.ts";
import {
  EffectWorker,
  INTERRUPTED_BY_RESTART,
  JOB_START_FAILED,
  layer as effectWorkerLayer,
  make as makeEffectWorker,
  MAX_OUTBOX_ATTEMPTS,
  OUTBOX_CONCURRENCY,
  retryDelay,
  RUNNER_CRASHED,
} from "./EffectWorker.ts";
import { EventSink, layer as eventSinkLayer, REPLAY_WINDOW } from "./EventSink.ts";
import { JobProgressHub, layer as jobProgressHubLayer } from "./JobProgressHub.ts";
import { LIVE_STREAM_MAX_ITEMS } from "./LiveStreamBudget.ts";
import {
  layer as orchestratorLayer,
  Orchestrator,
  type OrchestratorShape,
} from "./Orchestrator.ts";
import { layer as projectionStoreLayer, ProjectionStore } from "./ProjectionStore.ts";
import { layer as subscriptionsLayer, Subscriptions } from "./Subscriptions.ts";

const workspaceId = WorkspaceId.make("w1");
const jobId = JobId.make("j1");

const scriptedRunner = (updates: ReadonlyArray<RunnerUpdate>, failWith?: string) =>
  Layer.succeed(Runner, {
    run: () =>
      failWith === undefined
        ? Stream.fromIterable(updates)
        : Stream.fromIterable(updates).pipe(
            Stream.concat(Stream.fail(new RunnerError({ message: failWith }))),
          ),
  });

const completingRunner = scriptedRunner([
  { type: "progress", progress: 50, message: "Halfway" },
  { type: "completed", output: "Echo: go" },
]);

const createWorkspace: ClientCommand = {
  type: "workspace.create",
  commandId: CommandId.make("c-create"),
  workspaceId,
  name: "Main",
};
const startJob: ClientCommand = {
  type: "job.start",
  commandId: CommandId.make("c-start"),
  jobId,
  workspaceId,
  input: "go",
};

const getJob = Effect.gen(function* () {
  const projections = yield* ProjectionStore;
  return Option.getOrThrow(yield* projections.getJob(jobId).pipe(Effect.orDie));
});

const layerStorage = eventSinkLayer.pipe(
  Layer.provideMerge(effectOutboxLayer),
  Layer.provideMerge(projectionStoreLayer),
  Layer.provideMerge(Sqlite.layer),
  Layer.provide(ServerConfig.layerTest()),
  Layer.provide(NodeServices.layer),
);

/** Storage and the orchestrator, with no worker claiming rows. */
const layerStorageTest = orchestratorLayer.pipe(Layer.provideMerge(layerStorage));

/** The worker and its storage, with every dispatch going through `wrap`, and the worker's
 * outbox through `wrapOutbox`. */
const layerWithWrappedOrchestrator = <E, R>(
  runner: Layer.Layer<Runner, E, R>,
  wrap: (real: OrchestratorShape) => Effect.Effect<OrchestratorShape>,
  wrapOutbox: (real: EffectOutboxShape) => Effect.Effect<EffectOutboxShape> = Effect.succeed,
) => {
  const wrapped = Layer.effect(
    Orchestrator,
    Effect.gen(function* () {
      return yield* wrap(yield* Orchestrator);
    }),
  ).pipe(Layer.provide(orchestratorLayer));
  const workerOutbox = Layer.effect(
    EffectOutbox,
    Effect.gen(function* () {
      return yield* wrapOutbox(yield* EffectOutbox);
    }),
  );
  return effectWorkerLayer.pipe(
    Layer.provide(runner),
    Layer.provide(workerOutbox),
    Layer.provideMerge(wrapped),
    Layer.provideMerge(jobProgressHubLayer),
    Layer.provideMerge(layerStorage),
  );
};

/** The first `job.markStarted` dispatch fails. */
const layerWithFailingFirstStart = (startFailed: Deferred.Deferred<void>) =>
  layerWithWrappedOrchestrator(completingRunner, (real) =>
    Effect.gen(function* () {
      const failed = yield* Ref.make(false);
      return Orchestrator.of({
        dispatch: (command) =>
          command.type !== "job.markStarted"
            ? real.dispatch(command)
            : Effect.flatMap(Ref.getAndSet(failed, true), (already) =>
                already
                  ? real.dispatch(command)
                  : Deferred.succeed(startFailed, undefined).pipe(
                      Effect.andThen(Effect.die(new Error("disk I/O error"))),
                    ),
              ),
      });
    }),
  );

describe("orchestration", () => {
  it.effect("a started job runs to completion through the effect worker", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const worker = yield* EffectWorker;
      yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch(startJob);
      yield* worker.drain;
      const job = yield* getJob;
      assert.strictEqual(job.status, "succeeded");
      assert.strictEqual(job.output, "Echo: go");
      assert.strictEqual(job.progress, 100);
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("a retried command is applied once and returns the original sequence", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const sink = yield* EventSink;
      const first = yield* orchestrator.dispatch(createWorkspace);
      const retry = yield* orchestrator.dispatch(createWorkspace);
      assert.deepStrictEqual(retry, first);
      assert.strictEqual((yield* sink.readAfter(EventSequence.make(0))).events.length, 1);
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("a runner failure fails the job with the runner's message", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const worker = yield* EffectWorker;
      yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch(startJob);
      yield* worker.drain;
      const job = yield* getJob;
      assert.strictEqual(job.status, "failed");
      assert.strictEqual(job.error, "disk full");
    }).pipe(
      Effect.provide(
        layerServicesTest(
          scriptedRunner([{ type: "progress", progress: 10, message: null }], "disk full"),
        ),
      ),
    ),
  );

  it.effect("a crashing runner fails the job too", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const worker = yield* EffectWorker;
      yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch(startJob);
      yield* worker.drain;
      const job = yield* getJob;
      assert.strictEqual(job.status, "failed");
      assert.strictEqual(job.error, RUNNER_CRASHED);
    }).pipe(
      Effect.provide(
        layerServicesTest(
          Layer.succeed(Runner, {
            run: () =>
              Stream.make({
                type: "progress",
                progress: 250.7,
                message: null,
              } as RunnerUpdate).pipe(
                Stream.concat(Stream.die(new Error("segfault in a native module"))),
              ),
          }),
        ),
      ),
    ),
  );

  it.effect("cancelling a running job interrupts its runner", () => {
    const started = Deferred.makeUnsafe<void>();
    const interrupted = Deferred.makeUnsafe<void>();
    const blockingRunner = Layer.succeed(Runner, {
      run: () =>
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        ),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const worker = yield* EffectWorker;
      yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch(startJob);
      yield* Deferred.await(started);
      yield* orchestrator.dispatch({
        type: "job.cancel",
        commandId: CommandId.make("c-cancel"),
        jobId,
      });
      yield* worker.drain;
      yield* Deferred.await(interrupted);
      assert.strictEqual((yield* getJob).status, "cancelled");
    }).pipe(Effect.provide(layerServicesTest(blockingRunner)));
  });

  it.effect(
    "a job whose start failed to record runs after a backoff, without a new command",
    () => {
      const startFailed = Deferred.makeUnsafe<void>();
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator;
        const { stream: events } = yield* (yield* EventSink).live(() => true);
        yield* orchestrator.dispatch(createWorkspace);
        yield* orchestrator.dispatch(startJob);
        yield* Deferred.await(startFailed);
        assert.strictEqual((yield* getJob).status, "queued");
        yield* TestClock.adjust(retryDelay(0));
        yield* events.pipe(
          Stream.filter(({ event }) => event.type === "job.succeeded"),
          Stream.runHead,
        );
        assert.strictEqual((yield* getJob).output, "Echo: go");
      }).pipe(Effect.scoped, Effect.provide(layerWithFailingFirstStart(startFailed)));
    },
  );

  it.effect("a job settles once storage recovers from a long outage, and runs only once", () => {
    const runs = Ref.makeUnsafe(0);
    const finalReports = Ref.makeUnsafe(0);
    const finalReportFailed = Deferred.makeUnsafe<void>();
    const completed: RunnerUpdate = { type: "completed", output: "Echo: go" };
    const countingRunner = Layer.succeed(Runner, {
      run: () => Stream.fromEffect(Ref.update(runs, (n) => n + 1).pipe(Effect.as(completed))),
    });
    const countingFinalReports = (real: OrchestratorShape) =>
      Effect.succeed(
        Orchestrator.of({
          dispatch: (command) =>
            command.type !== "job.complete"
              ? real.dispatch(command)
              : Ref.update(finalReports, (n) => n + 1).pipe(
                  Effect.andThen(real.dispatch(command)),
                  Effect.tapCause(() => Deferred.succeed(finalReportFailed, undefined)),
                ),
        }),
      );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orchestrator = yield* Orchestrator;
      const worker = yield* EffectWorker;
      // While `outage` has a row, the job's final event and every finished outbox row fail to store.
      yield* sql`CREATE TABLE outage (since INTEGER)`;
      yield* sql`INSERT INTO outage VALUES (0)`;
      yield* sql`
        CREATE TRIGGER fail_final_event BEFORE INSERT ON events
        WHEN NEW.type = 'job.succeeded' AND EXISTS (SELECT 1 FROM outage)
        BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END
      `;
      yield* sql`
        CREATE TRIGGER fail_done_mark BEFORE UPDATE OF status ON outbox
        WHEN NEW.status = 'succeeded' AND EXISTS (SELECT 1 FROM outage)
        BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END
      `;
      yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch(startJob);
      yield* Deferred.await(finalReportFailed);
      yield* TestClock.adjust("1 minute");
      assert.isAbove(yield* Ref.get(finalReports), 6);
      assert.strictEqual((yield* getJob).status, "running");
      yield* sql`DELETE FROM outage`;
      yield* TestClock.adjust("10 seconds");
      yield* worker.drain;
      assert.strictEqual((yield* getJob).status, "succeeded");
      assert.strictEqual(yield* Ref.get(runs), 1);
    }).pipe(Effect.provide(layerWithWrappedOrchestrator(countingRunner, countingFinalReports)));
  });

  it.effect("a job left running by a stopped server fails when the worker starts", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      yield* orchestrator.dispatch(createWorkspace);
      // The job started, then the server stopped before the runner reported back.
      const sink = yield* EventSink;
      yield* sink.commit({
        receipt: Option.none(),
        events: [
          { type: "job.queued", jobId, workspaceId, input: "go" },
          { type: "job.started", jobId, workspaceId },
        ],
        effects: [],
      });
      // A second worker starting on this database stands in for the restarted server.
      yield* makeEffectWorker.pipe(Effect.provide(completingRunner), Effect.scoped);
      const job = yield* getJob;
      assert.strictEqual(job.status, "failed");
      assert.strictEqual(job.error, INTERRUPTED_BY_RESTART);
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );
});

const queued = (id: string): DomainEvent => ({
  type: "job.queued",
  jobId: JobId.make(id),
  workspaceId,
  input: "go",
});
const queuedIds = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);
const itemJobIds = (item: JobsStreamItem) =>
  item.type === "events"
    ? item.events.flatMap(({ event }) => ("jobId" in event ? [event.jobId as string] : []))
    : [];
/** Pulls one item at a time, so a test can commit or prune between two pages. */
const pullJobs = Effect.fn("test.pullJobs")(function* (cursor: EventSequence | undefined) {
  const pull = yield* Stream.toPull((yield* Subscriptions).jobs(workspaceId, cursor));
  return {
    next: Effect.map(pull, (items) => items[0]),
    through: (jobId: string) =>
      Stream.fromPull(Effect.succeed(pull)).pipe(
        Stream.takeUntil((item) => itemJobIds(item).includes(jobId)),
        Stream.runCollect,
      ),
  };
});
/** On a file, pages run on the reader worker beside the writer, as in production. */
const fileDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-resume-" });
  return {
    homeDir: stateDir,
    stateDir,
    secretsDir: path.join(stateDir, "secrets"),
    databasePath: path.join(stateDir, "state.sqlite"),
  };
});

describe("subscriptions", () => {
  it.effect("a new subscriber gets a snapshot, then live events after it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const subscriptions = yield* Subscriptions;
      yield* orchestrator.dispatch(createWorkspace);
      const items = yield* subscriptions
        .workspaces(undefined)
        .pipe(Stream.toQueue({ capacity: "unbounded" }));
      // The stream subscribes before it reads the snapshot, so a commit after it is live.
      const snapshot = yield* Queue.take(items);
      yield* orchestrator.dispatch({
        type: "workspace.rename",
        commandId: CommandId.make("c-rename"),
        workspaceId,
        name: "Renamed",
      });
      const live = yield* Queue.take(items);
      assert.deepStrictEqual(
        snapshot?.type === "snapshot" ? snapshot.workspaces.map((entry) => entry.name) : [],
        ["Main"],
      );
      assert.deepStrictEqual(
        live?.type === "events" ? live.events.map(({ event }) => event.type) : [],
        ["workspace.renamed"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("a resuming subscriber gets only the events it missed for its workspace", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const subscriptions = yield* Subscriptions;
      const { sequence } = yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch({
        type: "workspace.create",
        commandId: CommandId.make("c-other"),
        workspaceId: WorkspaceId.make("w2"),
        name: "Other",
      });
      yield* orchestrator.dispatch(startJob);
      yield* (yield* EffectWorker).drain;
      const [first] = yield* subscriptions
        .jobs(workspaceId, sequence)
        .pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(
        first?.type === "events" ? first.events.map(({ event }) => event.type) : [],
        ["job.queued", "job.started", "job.succeeded"],
      );
      // A cursor past the head (the server's database was replaced) starts over from a snapshot.
      const [restarted] = yield* subscriptions
        .jobs(workspaceId, EventSequence.make(999))
        .pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(restarted?.type, "snapshot");
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("a cursor older than the kept history gets a snapshot, a newer one its events", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink;
      const sql = yield* SqlClient.SqlClient;
      const subscriptions = yield* Subscriptions;
      const commit = (event: DomainEvent) =>
        sink.commit({ receipt: Option.none(), events: [event], effects: [] });
      const queueJob = (id: string) =>
        commit({ type: "job.queued", jobId: JobId.make(id), workspaceId, input: "go" });
      const old = yield* commit({ type: "workspace.created", workspaceId, name: "Main" });
      const marked = yield* queueJob("a1");
      // The first pass marks the head; the next one a replay window later prunes through it.
      assert.deepStrictEqual(yield* sink.pruneHistory, { deletedEvents: 0, deletedReceipts: 0 });
      yield* TestClock.adjust(REPLAY_WINDOW);
      const head = yield* queueJob("a2");
      assert.strictEqual((yield* sink.pruneHistory).deletedEvents, 2);
      const kept = yield* sql<{ readonly sequence: number }>`SELECT sequence FROM events`;
      assert.deepStrictEqual(
        kept.map((row) => row.sequence),
        [head],
      );

      const first = (cursor: EventSequence) =>
        subscriptions.jobs(workspaceId, cursor).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const missedPruned = yield* first(old);
      assert.deepStrictEqual(
        missedPruned.type === "snapshot" ? missedPruned.jobs.map((job) => job.id) : [],
        ["a1", "a2"],
      );
      const resumed = yield* first(marked);
      assert.deepStrictEqual(
        resumed.type === "events" ? resumed.events.map(({ sequence }) => sequence) : [],
        [head],
      );
      // A pruned cursor at the head missed nothing.
      assert.strictEqual((yield* first(head)).type, "events");
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("a resume sends each event once when another workspace's event is the head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const sink = yield* EventSink;
      const otherWorkspaceId = WorkspaceId.make("w2");
      const { sequence: cursor } = yield* orchestrator.dispatch(createWorkspace);
      const commit = (event: DomainEvent) =>
        sink.commit({ receipt: Option.none(), events: [event], effects: [] });
      const queueJob = (id: string) =>
        commit({ type: "job.queued", jobId: JobId.make(id), workspaceId, input: "go" });
      yield* queueJob("a1");
      // Commits between subscribing and reading reach the stream twice, live and in the read.
      const racingSink = EventSink.of({
        ...sink,
        live: (matches, limits) =>
          Effect.tap(sink.live(matches, limits), () =>
            Effect.andThen(
              queueJob("a2"),
              commit({ type: "workspace.created", workspaceId: otherWorkspaceId, name: "Other" }),
            ).pipe(Effect.orDie),
          ),
      });
      const subscriptions = yield* Effect.provide(
        Effect.service(Subscriptions),
        // Fresh, or the memoized instance on the real sink comes back.
        Layer.fresh(subscriptionsLayer).pipe(Layer.provide(Layer.succeed(EventSink, racingSink))),
      );
      const items = yield* subscriptions
        .jobs(workspaceId, cursor)
        .pipe(Stream.toQueue({ capacity: "unbounded" }));
      const missed = yield* Queue.take(items);
      yield* commit({ type: "workspace.renamed", workspaceId: otherWorkspaceId, name: "Renamed" });
      yield* queueJob("a3");
      const live = yield* Queue.take(items);
      const jobIds = (item: typeof missed) =>
        item.type === "events"
          ? item.events.map(({ event }) => ("jobId" in event ? event.jobId : event.type))
          : [];
      assert.deepStrictEqual(jobIds(missed), ["a1", "a2"]);
      assert.deepStrictEqual(jobIds(live), ["a3"]);
    }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect(
    "a resume streams what it missed in pages of rows and bytes, past unreadable rows",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink;
        const sql = yield* SqlClient.SqlClient;
        const commit = (events: ReadonlyArray<DomainEvent>) =>
          sink.commit({ receipt: Option.none(), events, effects: [] });
        // A newer build's event: skipped, yet a page counts its row and bytes, so neither ends it.
        const insertUnreadable = (payload: string) =>
          sql`
          INSERT INTO events (occurred_at, type, workspace_id, payload)
          VALUES (0, 'job.paused', ${workspaceId}, ${payload})
        `;
        const large = (id: string, bytes: number): DomainEvent => ({
          type: "job.queued",
          jobId: JobId.make(id),
          workspaceId,
          input: "x".repeat(bytes),
        });
        const cursor = yield* commit([{ type: "workspace.created", workspaceId, name: "Main" }]);
        yield* Effect.forEach(Array.from({ length: 5 }), () =>
          insertUnreadable('{"type":"job.paused"}'),
        );
        yield* commit(queuedIds("a", 600).map(queued));
        // Three 0.4-cap events: the third does not fit beside the small ones and two others.
        yield* commit(["b0", "b1", "b2"].map((id) => large(id, 26_000)));
        yield* insertUnreadable(JSON.stringify({ type: "job.paused", note: "x".repeat(46_000) }));
        // Larger than the cap on its own, so it goes out alone.
        yield* commit([large("b3", 26_000), large("h0", 100_000)]);
        const pageBytes = 65_536;
        // A smaller cap than production's, so the test stores kilobytes, not megabytes.
        const smallPages = EventSink.of({
          ...sink,
          readAfter: (sequence, options) =>
            sink.readAfter(sequence, { ...options, maxBytes: pageBytes }),
        });
        const jobs = yield* pullJobs(cursor).pipe(
          Effect.provide(
            Layer.fresh(subscriptionsLayer).pipe(
              Layer.provide(Layer.succeed(EventSink, smallPages)),
            ),
          ),
        );
        const first = yield* jobs.next;
        // Past the head the resume read, so only the live tail may send it.
        yield* commit([queued("raced")]);
        const rest = yield* jobs.through("raced");

        const items = [first!, ...rest];
        assert.deepStrictEqual(
          items.map((item) => itemJobIds(item).length),
          [251, 256, 95, 1, 1, 1, 1],
        );
        assert.deepStrictEqual(items.flatMap(itemJobIds), [
          ...queuedIds("a", 600),
          "b0",
          "b1",
          "b2",
          "b3",
          "h0",
          "raced",
        ]);
        const sizes = new Map(
          (yield* sql<{ readonly sequence: number; readonly size: number }>`
          SELECT sequence, octet_length(payload) AS size FROM events
        `).map((row) => [row.sequence, row.size]),
        );
        for (const item of items) {
          const events = item.type === "events" ? item.events : [];
          const bytes = events.reduce((total, { sequence }) => total + sizes.get(sequence)!, 0);
          if (events.length > 1) assert.isAtMost(bytes, pageBytes);
        }
      }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("a resume whose next page was pruned sends a snapshot instead, then live", () =>
    Effect.gen(function* () {
      const database = yield* fileDatabase;
      yield* Effect.gen(function* () {
        const sink = yield* EventSink;
        const commit = (events: ReadonlyArray<DomainEvent>) =>
          sink.commit({ receipt: Option.none(), events, effects: [] });
        const cursor = yield* commit([{ type: "workspace.created", workspaceId, name: "Main" }]);
        yield* commit(queuedIds("a", 300).map(queued));
        // Marks the head; the pass a replay window later prunes through it.
        yield* sink.pruneHistory;
        yield* TestClock.adjust(REPLAY_WINDOW);
        // The second page is read ahead of the client; it waits at its start for the race.
        const secondPage = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let reads = 0;
        const gatedSink = EventSink.of({
          ...sink,
          replayBounds: Effect.suspend(() =>
            reads++ === 1
              ? Deferred.succeed(secondPage, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(sink.replayBounds),
                )
              : sink.replayBounds,
          ),
        });
        const jobs = yield* pullJobs(cursor).pipe(
          Effect.provide(
            Layer.fresh(subscriptionsLayer).pipe(
              Layer.provide(Layer.succeed(EventSink, gatedSink)),
            ),
          ),
        );
        const first = yield* Effect.forkChild(jobs.next);
        yield* Deferred.await(secondPage);
        // Buffered live while the snapshot covers it, so it must not come again.
        const raced = yield* commit([queued("raced")]);
        const { deletedEvents } = yield* sink.pruneHistory;
        yield* Deferred.succeed(release, undefined);
        const firstPage = yield* Fiber.join(first);
        const snapshot = yield* jobs.next;
        assert.isAbove(deletedEvents, 0);
        yield* commit([queued("live")]);
        const live = yield* jobs.through("live");

        assert.deepStrictEqual(itemJobIds(firstPage!), queuedIds("a", 256));
        assert.deepStrictEqual(
          snapshot?.type === "snapshot"
            ? [snapshot.sequence, snapshot.jobs.map((job) => job.id).toSorted()]
            : [],
          [raced, [...queuedIds("a", 300), "raced"].toSorted()],
        );
        assert.deepStrictEqual(live.map(itemJobIds), [["live"]]);
      }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner, database)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const renameWorkspace = (id: WorkspaceId, name: string, commandId: string): ClientCommand => ({
  type: "workspace.rename",
  commandId: CommandId.make(commandId),
  workspaceId: id,
  name,
});

describe("receipts and locks", () => {
  it.effect("a retried rejection gets the recorded answer, even after the state changed", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const first = yield* orchestrator.dispatch(startJob).pipe(Effect.flip);
      yield* orchestrator.dispatch(createWorkspace);
      const retry = yield* orchestrator.dispatch(startJob).pipe(Effect.flip);
      assert.deepStrictEqual(retry, first);
      assert.strictEqual(retry.message, "Workspace not found.");
      assert.isTrue(Option.isNone(yield* (yield* ProjectionStore).getJob(jobId)));
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("a command id reused for another record is refused", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      yield* orchestrator.dispatch(createWorkspace);
      const reused = yield* orchestrator
        .dispatch({ ...createWorkspace, workspaceId: WorkspaceId.make("w2") })
        .pipe(Effect.flip);
      assert.strictEqual(reused.message, "This command id was already used for another record.");
      // A recorded rejection answers only for its own record too.
      yield* orchestrator
        .dispatch({ ...startJob, workspaceId: WorkspaceId.make("missing") })
        .pipe(Effect.flip);
      const reusedRejection = yield* orchestrator
        .dispatch({ ...startJob, jobId: JobId.make("j2") })
        .pipe(Effect.flip);
      assert.strictEqual(
        reusedRejection.message,
        "This command id was already used for another record.",
      );
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect("commands on different workspaces run in parallel, on one workspace in turn", () =>
    Effect.gen(function* () {
      const real = yield* ProjectionStore;
      const otherWorkspaceId = WorkspaceId.make("w2");
      yield* real.getWorkspace(workspaceId);
      yield* (yield* Orchestrator).dispatch(createWorkspace);
      yield* (yield* Orchestrator).dispatch({
        ...createWorkspace,
        commandId: CommandId.make("c-create-2"),
        workspaceId: otherWorkspaceId,
      });
      // The first read of w1 waits for `release`; every read of w1 is counted.
      const release = yield* Deferred.make<void>();
      const reads = yield* Queue.unbounded<WorkspaceId>();
      const gated = ProjectionStore.of({
        ...real,
        getWorkspace: (id) =>
          Effect.gen(function* () {
            const first = id === workspaceId && (yield* Queue.size(reads)) === 0;
            if (id === workspaceId) yield* Queue.offer(reads, id);
            if (first) yield* Deferred.await(release);
            return yield* real.getWorkspace(id);
          }),
      });
      const orchestrator = yield* Effect.provide(
        Effect.service(Orchestrator),
        Layer.fresh(orchestratorLayer).pipe(Layer.provide(Layer.succeed(ProjectionStore, gated))),
      );
      const first = yield* orchestrator
        .dispatch(renameWorkspace(workspaceId, "Renamed", "c-rename-1"))
        .pipe(Effect.forkChild);
      yield* Queue.take(reads);
      const second = yield* orchestrator
        .dispatch(renameWorkspace(workspaceId, "Renamed", "c-rename-2"))
        .pipe(Effect.forkChild);
      // The other workspace's command finishes while w1's first command still holds its lock.
      yield* orchestrator.dispatch(renameWorkspace(otherWorkspaceId, "Other", "c-rename-3"));
      assert.strictEqual(yield* Queue.size(reads), 0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.joinAll([first, second]);
      // The second decision saw the first rename, so it changed nothing.
      const renames = (yield* (yield* EventSink).readAfter(EventSequence.make(0))).events.filter(
        ({ event }) => event.type === "workspace.renamed",
      );
      assert.deepStrictEqual(
        renames.map(({ event }) => event.workspaceId),
        [otherWorkspaceId, workspaceId],
      );
    }).pipe(Effect.provide(layerServicesTest(completingRunner))),
  );
});

/** Commands whose type is in `broken` die, and each start attempt is offered to `attempts`. */
const layerWithBrokenCommands = (
  broken: Ref.Ref<ReadonlySet<string>>,
  attempts: Queue.Queue<JobId>,
) =>
  layerWithWrappedOrchestrator(completingRunner, (real) =>
    Effect.succeed(
      Orchestrator.of({
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type === "job.markStarted") yield* Queue.offer(attempts, command.jobId);
            if ((yield* Ref.get(broken)).has(command.type)) {
              return yield* Effect.die(new Error("disk I/O error"));
            }
            return yield* real.dispatch(command);
          }),
      }),
    ),
  );

describe("outbox", () => {
  it.effect("a job whose start keeps failing fails visibly, and its row stays for a retry", () =>
    Effect.gen(function* () {
      const broken = yield* Ref.make<ReadonlySet<string>>(new Set(["job.markStarted"]));
      const attempts = yield* Queue.unbounded<JobId>();
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator;
        const outbox = yield* EffectOutbox;
        const worker = yield* EffectWorker;
        yield* orchestrator.dispatch(createWorkspace);
        yield* orchestrator.dispatch(startJob);
        // Backoffs of 100, 200, 400 and 800 ms between the attempts.
        yield* Queue.take(attempts);
        yield* TestClock.adjust("2 seconds");
        yield* worker.drain;
        assert.strictEqual(yield* Queue.size(attempts), MAX_OUTBOX_ATTEMPTS - 1);
        const [failed] = yield* outbox.listFailed;
        assert.strictEqual(failed?.type, "job.run");
        assert.strictEqual(failed?.entity, `job:${jobId}`);
        assert.strictEqual(failed?.attempts, MAX_OUTBOX_ATTEMPTS);
        assert.include(failed?.lastError ?? "", "disk I/O error");
        const job = yield* getJob;
        assert.strictEqual(job.status, "failed");
        assert.strictEqual(job.error, JOB_START_FAILED);

        // The job already failed, so another round would not run it: the retry says so instead.
        yield* Ref.set(broken, new Set());
        const refused = yield* outbox.retryFailed(failed!.id).pipe(Effect.flip);
        assert.deepStrictEqual(refused, new OutboxRetryRefusedError({ id: failed!.id, jobId }));
        assert.isFalse(yield* outbox.retryFailed(failed!.id + 1));
        yield* worker.drain;
        assert.strictEqual((yield* getJob).status, "failed");
        assert.deepStrictEqual(yield* outbox.listFailed, [failed!]);
      }).pipe(Effect.provide(layerWithBrokenCommands(broken, attempts)));
    }),
  );

  it.effect("a failed row of a job that has not run yet goes back to the queue", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox;
      yield* (yield* Orchestrator).dispatch(createWorkspace);
      yield* (yield* Orchestrator).dispatch(startJob);
      yield* sql`UPDATE outbox SET status = 'failed', completed_at = 0`;
      assert.isTrue(yield* outbox.retryFailed((yield* outbox.listFailed)[0]!.id));
      assert.deepStrictEqual(yield* outbox.listFailed, []);
    }).pipe(Effect.provide(layerStorageTest)),
  );

  it.effect("a retry that loses the race to another retry learns the row is already queued", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox;
      yield* (yield* Orchestrator).dispatch(createWorkspace);
      yield* (yield* Orchestrator).dispatch(startJob);
      yield* sql`UPDATE outbox SET status = 'failed', completed_at = 0`;
      // The other retry lands between this retry's read and its update.
      yield* sql`
        CREATE TRIGGER concurrent_retry BEFORE UPDATE OF attempt_count ON outbox
        WHEN OLD.status = 'failed' AND NEW.attempt_count = 0 BEGIN
          UPDATE outbox SET status = 'pending' WHERE id = OLD.id;
          SELECT RAISE(IGNORE);
        END
      `;
      assert.isFalse(yield* outbox.retryFailed((yield* outbox.listFailed)[0]!.id));
      assert.deepStrictEqual(yield* outbox.listFailed, []);
    }).pipe(Effect.provide(layerStorageTest)),
  );

  it.effect("an unreadable row stays claimable until its failure is stored", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox;
      yield* sql`
        INSERT INTO outbox (
          entity, type, payload, status, attempt_count, available_at, created_at, updated_at
        )
        VALUES ('job:j9', 'job.unknown', '{}', 'pending', 0, 0, 0, 0)
      `;
      yield* sql`
        CREATE TRIGGER broken_settle BEFORE UPDATE OF status ON outbox
        WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END
      `;
      yield* outbox.claimNext("worker-test").pipe(Effect.flip);
      const rows = () =>
        sql<{ readonly status: string; readonly lease_owner: string | null }>`
          SELECT status, lease_owner FROM outbox
        `;
      assert.deepStrictEqual(yield* rows(), [{ status: "pending", lease_owner: null }]);

      yield* sql`DROP TRIGGER broken_settle`;
      assert.isTrue(Option.isNone(yield* outbox.claimNext("worker-test")));
      assert.deepStrictEqual(yield* rows(), [{ status: "failed", lease_owner: null }]);
      // Another round would fail it again, so a retry refuses it.
      const [unreadable] = yield* outbox.listFailed;
      const refused = yield* outbox.retryFailed(unreadable!.id).pipe(Effect.flip);
      assert.deepStrictEqual(refused, new OutboxRetryRefusedError({ id: unreadable!.id }));
      assert.deepStrictEqual(yield* rows(), [{ status: "failed", lease_owner: null }]);
      // Only an admin's discard clears it.
      assert.isTrue(yield* outbox.discardFailed(unreadable!.id));
      assert.deepStrictEqual(yield* rows(), []);
      assert.isFalse(yield* outbox.discardFailed(unreadable!.id));
    }).pipe(Effect.provide(layerStorageTest)),
  );

  it.effect("a discard removes a failed row and never a pending or running one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox;
      const statuses = () =>
        sql<{ readonly id: number; readonly status: string }>`
          SELECT id, status FROM outbox ORDER BY id
        `;
      yield* (yield* Orchestrator).dispatch(createWorkspace);
      yield* (yield* Orchestrator).dispatch(startJob);
      const [queued] = yield* statuses();
      assert.strictEqual(queued?.status, "pending");
      assert.isFalse(yield* outbox.discardFailed(queued!.id));

      yield* outbox.claimNext("worker-test");
      assert.deepStrictEqual(yield* statuses(), [{ id: queued!.id, status: "running" }]);
      assert.isFalse(yield* outbox.discardFailed(queued!.id));

      yield* outbox.fail(queued!.id, "worker-test", "disk I/O error");
      assert.isTrue(yield* outbox.discardFailed(queued!.id));
      assert.deepStrictEqual(yield* statuses(), []);
    }).pipe(Effect.provide(layerStorageTest)),
  );

  it.effect("a job outlives a storage outage longer than its row's attempts, then runs", () =>
    Effect.gen(function* () {
      const broken = yield* Ref.make<ReadonlySet<string>>(new Set(["job.markStarted", "job.fail"]));
      const attempts = yield* Queue.unbounded<JobId>();
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator;
        const outbox = yield* EffectOutbox;
        const worker = yield* EffectWorker;
        yield* orchestrator.dispatch(createWorkspace);
        yield* orchestrator.dispatch(startJob);
        yield* Queue.take(attempts);
        yield* TestClock.adjust("1 minute");
        assert.isAbove(yield* Queue.size(attempts), MAX_OUTBOX_ATTEMPTS);
        assert.deepStrictEqual(yield* outbox.listFailed, []);
        assert.strictEqual((yield* getJob).status, "queued");

        yield* Ref.set(broken, new Set());
        yield* TestClock.adjust("10 seconds");
        yield* worker.drain;
        assert.strictEqual((yield* getJob).status, "succeeded");
        assert.deepStrictEqual(yield* outbox.listFailed, []);
      }).pipe(Effect.provide(layerWithBrokenCommands(broken, attempts)));
    }),
  );

  it.effect("at most OUTBOX_CONCURRENCY rows are handled at once", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const entered = yield* Queue.unbounded<JobId>();
      const jobs = Array.from({ length: OUTBOX_CONCURRENCY + 2 }, (_, index) =>
        JobId.make(`job-${index}`),
      );
      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator;
        yield* orchestrator.dispatch(createWorkspace);
        for (const id of jobs) {
          yield* orchestrator.dispatch({ ...startJob, commandId: CommandId.make(id), jobId: id });
        }
        yield* Queue.takeN(entered, OUTBOX_CONCURRENCY);
        // Each handler holds its slot, so the remaining rows wait unclaimed.
        const statuses = yield* sql<{ readonly status: string; readonly count: number }>`
        SELECT status, COUNT(*) AS count FROM outbox GROUP BY status ORDER BY status
      `;
        assert.deepStrictEqual(statuses, [
          { status: "pending", count: 2 },
          { status: "running", count: OUTBOX_CONCURRENCY },
        ]);
        yield* Deferred.succeed(release, undefined);
        yield* (yield* EffectWorker).drain;
        const projections = yield* ProjectionStore;
        const settled = yield* Effect.forEach(jobs, (id) =>
          projections.getJob(id).pipe(Effect.map(Option.getOrThrow)),
        );
        assert.isTrue(settled.every((job) => job.status === "succeeded"));
      }).pipe(
        Effect.provide(
          layerWithWrappedOrchestrator(completingRunner, (real) =>
            Effect.succeed(
              Orchestrator.of({
                dispatch: (command) =>
                  command.type !== "job.markStarted"
                    ? real.dispatch(command)
                    : Queue.offer(entered, command.jobId).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(real.dispatch(command)),
                      ),
              }),
            ),
          ),
        ),
      );
    }),
  );

  it.effect("a full worker claims the next row as a slot frees, without a drain", () =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<JobId>();
      const jobs = Array.from({ length: OUTBOX_CONCURRENCY + 1 }, (_, index) =>
        JobId.make(`job-${index}`),
      );
      const releases = new Map(jobs.map((id) => [id, Deferred.makeUnsafe<void>()]));
      // The first finished row keeps its slot until the full worker woke and went back to waiting.
      const armed = yield* Ref.make(false);
      const woke = yield* Ref.make(false);
      const rewaited = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator;
        yield* orchestrator.dispatch(createWorkspace);
        for (const id of jobs) {
          yield* orchestrator.dispatch({ ...startJob, commandId: CommandId.make(id), jobId: id });
        }
        yield* Queue.takeN(entered, OUTBOX_CONCURRENCY);
        yield* Deferred.succeed(releases.get(jobs[0]!)!, undefined);
        assert.strictEqual(yield* Queue.take(entered), jobs[OUTBOX_CONCURRENCY]);
        yield* Effect.forEach(releases.values(), (release) => Deferred.succeed(release, undefined));
        yield* (yield* EffectWorker).drain;
        const projections = yield* ProjectionStore;
        const settled = yield* Effect.forEach(jobs, (id) =>
          projections.getJob(id).pipe(Effect.map(Option.getOrThrow)),
        );
        assert.isTrue(settled.every((job) => job.status === "succeeded"));
      }).pipe(
        Effect.provide(
          layerWithWrappedOrchestrator(
            completingRunner,
            (real) =>
              Effect.succeed(
                Orchestrator.of({
                  dispatch: (command) =>
                    command.type !== "job.markStarted"
                      ? real.dispatch(command)
                      : Queue.offer(entered, command.jobId).pipe(
                          Effect.andThen(Deferred.await(releases.get(command.jobId)!)),
                          Effect.andThen(real.dispatch(command)),
                        ),
                }),
              ),
            (real) =>
              Effect.succeed(
                EffectOutbox.of({
                  ...real,
                  awaitAvailable: Effect.gen(function* () {
                    if (yield* Ref.get(woke)) yield* Deferred.succeed(rewaited, undefined);
                    yield* real.awaitAvailable;
                    if (yield* Ref.get(armed)) yield* Ref.set(woke, true);
                  }),
                  succeed: (id, workerId) =>
                    Ref.set(armed, true).pipe(
                      Effect.andThen(real.succeed(id, workerId)),
                      Effect.andThen(Deferred.await(rewaited)),
                    ),
                }),
              ),
          ),
        ),
      );
    }),
  );

  it.effect("drain waits for a running job, not only for the queue", () => {
    const started = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<void>();
    const gatedRunner = Layer.succeed(Runner, {
      run: () =>
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ type: "completed", output: "done" } as RunnerUpdate),
          ),
        ),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const worker = yield* EffectWorker;
      yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch(startJob);
      yield* Deferred.await(started);
      const drained = yield* Effect.forkChild(worker.drain, { startImmediately: true });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(drained);
      assert.strictEqual((yield* getJob).status, "succeeded");
    }).pipe(Effect.provide(layerServicesTest(gatedRunner)));
  });
});

describe("job progress", () => {
  it.effect("progress reaches subscribers through the hub, in range, and not the event log", () => {
    const reported = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<void>();
    const reportingRunner = Layer.succeed(Runner, {
      run: () =>
        Stream.make({ type: "progress", progress: 250.7, message: "Almost" } as RunnerUpdate).pipe(
          Stream.concat(
            Stream.fromEffect(
              Deferred.succeed(reported, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({ type: "completed", output: "done" } as RunnerUpdate),
              ),
            ),
          ),
        ),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const hub = yield* JobProgressHub;
      const early = yield* hub
        .subscribe(workspaceId)
        .pipe(Stream.toQueue({ capacity: "unbounded" }));
      yield* orchestrator.dispatch(createWorkspace);
      yield* orchestrator.dispatch(startJob);
      yield* Deferred.await(reported);
      const update = { jobId, progress: 100, message: "Almost" };
      assert.deepStrictEqual(yield* Queue.take(early), { type: "progress", updates: [update] });
      // A subscriber that joins later gets the current value first.
      const [late] = yield* hub.subscribe(workspaceId).pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(late, { type: "progress", updates: [update] });
      const { events } = yield* (yield* EventSink).readAfter(EventSequence.make(0));
      assert.deepStrictEqual(
        events.map(({ event }) => event.type),
        ["workspace.created", "job.queued", "job.started"],
      );
      yield* Deferred.succeed(finish, undefined);
      yield* (yield* EffectWorker).drain;
      assert.strictEqual((yield* getJob).progress, 100);
    }).pipe(Effect.scoped, Effect.provide(layerServicesTest(reportingRunner)));
  });
});

describe("live buffer", () => {
  it.effect("a reader that falls a full buffer behind gets an error to resume from", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator;
      const sink = yield* EventSink;
      const subscriptions = yield* Subscriptions;
      yield* orchestrator.dispatch(createWorkspace);
      const pull = yield* Stream.toPull(subscriptions.workspaces(undefined));
      const [snapshot] = yield* pull;
      assert.strictEqual(snapshot?.type, "snapshot");
      // The reader pulls nothing while the events arrive.
      yield* sink.commit({
        receipt: Option.none(),
        events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
          type: "workspace.renamed" as const,
          workspaceId,
          name: `Name ${index}`,
        })),
        effects: [],
      });
      const exit = yield* Effect.exit(pull);
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(
        Exit.isFailure(exit) ? exit.cause.reasons.map((reason) => reason._tag) : [],
        ["Fail"],
      );
      assert.strictEqual(
        Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
          ? (exit.cause.reasons[0].error as { readonly _tag: string })._tag
          : undefined,
        "LiveStreamBufferError",
      );
    }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner))),
  );

  it.effect(
    "a reader that falls a full buffer behind mid-resume gets the error before the rest",
    () =>
      Effect.gen(function* () {
        const database = yield* fileDatabase;
        yield* Effect.gen(function* () {
          const sink = yield* EventSink;
          const commit = (events: ReadonlyArray<DomainEvent>) =>
            sink.commit({ receipt: Option.none(), events, effects: [] });
          const cursor = yield* commit([{ type: "workspace.created", workspaceId, name: "Main" }]);
          yield* commit(queuedIds("a", 5).map(queued));
          // One event per page. The third read runs ahead while the client holds the second page
          // unread, and waits inside its read transaction until something cancels it.
          const thirdRead = yield* Deferred.make<void>();
          const cancelled = yield* Deferred.make<void>();
          let reads = 0;
          const onePerPage = EventSink.of({
            ...sink,
            readAfter: (sequence, options) =>
              Effect.suspend(() =>
                ++reads === 3
                  ? Deferred.succeed(thirdRead, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
                    )
                  : sink.readAfter(sequence, { ...options, maxBytes: 1 }),
              ),
          });
          const jobs = yield* pullJobs(cursor).pipe(
            Effect.provide(
              Layer.fresh(subscriptionsLayer).pipe(
                Layer.provide(Layer.succeed(EventSink, onePerPage)),
              ),
            ),
          );
          const first = yield* jobs.next;
          yield* Deferred.await(thirdRead);
          // The client reads nothing while the events arrive.
          yield* commit(queuedIds("live", LIVE_STREAM_MAX_ITEMS + 1).map(queued));
          // The read ahead ends before the client pulls again, and nothing reads further pages.
          yield* Deferred.await(cancelled);
          const error = yield* Effect.flip(jobs.next);

          assert.deepStrictEqual(itemJobIds(first!), ["a0"]);
          assert.strictEqual(error._tag, "LiveStreamBufferError");
          assert.strictEqual(reads, 3);
        }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner, database)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("live events a resume already replays do not count against its buffer", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink;
      const sql = yield* SqlClient.SqlClient;
      const commit = (events: ReadonlyArray<DomainEvent>) =>
        sink.commit({ receipt: Option.none(), events, effects: [] });
      const cursor = yield* commit([{ type: "workspace.created", workspaceId, name: "Main" }]);
      // Committed before the resume reads the head, published only after it.
      const committed = yield* Deferred.make<void>();
      const publish = yield* Deferred.make<void>();
      const late = yield* sql
        .withTransaction(
          Effect.andThen(
            sql.afterCommit(
              Deferred.succeed(committed, undefined).pipe(Effect.andThen(Deferred.await(publish))),
            ),
            commit(queuedIds("a", 3).map(queued)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(committed);
      const smallBuffer = EventSink.of({
        ...sink,
        live: (matches) => sink.live(matches, { maxItems: 2 }),
      });
      const jobs = yield* pullJobs(cursor).pipe(
        Effect.provide(
          Layer.fresh(subscriptionsLayer).pipe(
            Layer.provide(Layer.succeed(EventSink, smallBuffer)),
          ),
        ),
      );
      const replayed = yield* jobs.next;
      yield* Deferred.succeed(publish, undefined);
      yield* Fiber.join(late);
      yield* commit([queued("live")]);
      const live = yield* jobs.next;

      assert.deepStrictEqual([replayed!, live!].map(itemJobIds), [queuedIds("a", 3), ["live"]]);
    }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner))),
  );

  // One event per page: "big" serializes to about 4.1 kB, then "small"; "live" to about 1.6 kB.
  it.effect.each([
    {
      reader: "holds a resume page",
      resume: true,
      maxBytes: 5_000,
      pulls: 1,
      outcome: "LiveStreamBufferError",
    },
    {
      reader: "pulled past a resume page",
      resume: true,
      maxBytes: 5_000,
      pulls: 2,
      outcome: "live",
    },
    { reader: "holds a snapshot", resume: false, maxBytes: 5_000, pulls: 1, outcome: "live" },
    {
      reader: "holds an event larger than the whole buffer",
      resume: true,
      maxBytes: 2_500,
      pulls: 1,
      outcome: "small,live",
    },
  ])(
    "what a reader holds unread counts against its live buffer, a snapshot aside: $reader",
    ({ resume, maxBytes, pulls, outcome }) =>
      Effect.gen(function* () {
        const sink = yield* EventSink;
        const commit = (events: ReadonlyArray<DomainEvent>) =>
          sink.commit({ receipt: Option.none(), events, effects: [] });
        const withInput = (id: string, length: number): DomainEvent => ({
          type: "job.queued",
          jobId: JobId.make(id),
          workspaceId,
          input: "x".repeat(length),
        });
        const cursor = yield* commit([{ type: "workspace.created", workspaceId, name: "Main" }]);
        yield* commit([withInput("big", 4_000), queued("small")]);
        const smallBuffer = EventSink.of({
          ...sink,
          readAfter: (sequence, options) => sink.readAfter(sequence, { ...options, maxBytes: 1 }),
          live: (matches) => sink.live(matches, { maxBytes }),
        });
        const jobs = yield* pullJobs(resume ? cursor : undefined).pipe(
          Effect.provide(
            Layer.fresh(subscriptionsLayer).pipe(
              Layer.provide(Layer.succeed(EventSink, smallBuffer)),
            ),
          ),
        );
        for (let pull = 0; pull < pulls; pull += 1) yield* jobs.next;
        yield* commit([withInput("live", 1_500)]);
        const result = yield* Effect.result(jobs.through("live"));

        assert.strictEqual(
          result._tag === "Failure"
            ? result.failure._tag
            : result.success.flatMap(itemJobIds).join(","),
          outcome,
        );
      }).pipe(Effect.scoped, Effect.provide(layerServicesTest(completingRunner))),
  );
});
