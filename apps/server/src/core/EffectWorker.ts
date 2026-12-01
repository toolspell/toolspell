// Attempt cap, concurrency and leases adapted from T3 Code (MIT):
// apps/server/src/orchestration-v2/EffectWorker.ts.
import type { JobId, WorkspaceId } from "@toolspell/contracts";
import { makeDrainableWorker } from "@toolspell/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import { Runner, type RunnerUpdate } from "../runners/Runner.ts";
import type { Command, OutboxEffect } from "./Decider.ts";
import { EffectOutbox, type ClaimedEffect } from "./EffectOutbox.ts";
import { JobProgressHub } from "./JobProgressHub.ts";
import { Orchestrator } from "./Orchestrator.ts";
import { ProjectionStore } from "./ProjectionStore.ts";

export const INTERRUPTED_BY_RESTART = "The server stopped while this job was running.";
export const RUNNER_CRASHED = "The runner stopped unexpectedly.";
export const JOB_START_FAILED = "The server could not start this job.";

/** Attempts an outbox row gets before it fails and waits for an admin's retry. */
export const MAX_OUTBOX_ATTEMPTS = 5;
/** Outbox rows handled at once. A job's runner runs beyond its row and does not hold a slot. */
export const OUTBOX_CONCURRENCY = 4;
// Notifications wake the worker; this catches a missed one.
const LIVENESS_POLL = Duration.seconds(30);
const CLAIM_FAILURE_COOLDOWN = Duration.seconds(1);

/** Wait before retrying a failed outbox row or final report: 100 ms, doubling, at most 10 s. */
export const retryDelay = (attempt: number) =>
  Duration.millis(Math.min(10_000, 100 * 2 ** attempt));

/** Runners report loosely; the contract wants an integer from 0 to 100. */
const toProgress = (value: number) =>
  Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0;

export interface EffectWorkerShape {
  /**
   * Resolves once no outbox work is pending and no job is running. A row in a retry backoff
   * counts as pending, so a test advances the clock past it. Tests wait on this instead of
   * sleeping.
   */
  readonly drain: Effect.Effect<void>;
}

export class EffectWorker extends Context.Service<EffectWorker, EffectWorkerShape>()(
  "toolspell/core/EffectWorker",
) {}

export const make = Effect.gen(function* () {
  const outbox = yield* EffectOutbox;
  const orchestrator = yield* Orchestrator;
  const projections = yield* ProjectionStore;
  const progress = yield* JobProgressHub;
  const runner = yield* Runner;
  const runningJobs = yield* FiberMap.make<JobId>();
  const workerId = `worker-${(yield* Random.nextInt).toString(36)}`;

  // Runner reports go back through the orchestrator like any other command, so the
  // decider can drop the ones that arrive after a cancel.
  const report = (command: Command) =>
    orchestrator.dispatch(command).pipe(Effect.asVoid, Effect.orDie);

  // A lost write would leave a job running or a row leased, so it retries until storage
  // recovers. The runner fiber stays registered meanwhile, which keeps the job from rerunning.
  const untilStored = Effect.fnUntraced(function* <E>(
    what: string,
    write: Effect.Effect<unknown, E>,
  ) {
    let attempt = 0;
    while (true) {
      const stored = yield* Effect.exit(write);
      if (Exit.isSuccess(stored)) return;
      yield* Effect.logWarning(`Could not ${what}; retrying`, stored.cause);
      yield* Effect.sleep(retryDelay(attempt++));
    }
  });

  const settle = (command: Command & { readonly jobId: JobId }) =>
    untilStored(`settle job ${command.jobId}`, orchestrator.dispatch(command)).pipe(
      Effect.withSpan("EffectWorker.settle"),
    );

  const runJob = Effect.fn("EffectWorker.runJob")(
    function* (jobId: JobId, workspaceId: WorkspaceId, input: string) {
      const output = yield* Ref.make<string | undefined>(undefined);
      const outcome = yield* runner.run({ jobId, input }).pipe(
        Stream.runForEach((update: RunnerUpdate) =>
          update.type === "completed"
            ? Ref.set(output, update.output)
            : progress.report(workspaceId, {
                jobId,
                progress: toProgress(update.progress),
                message: update.message,
              }),
        ),
        Effect.exit,
      );
      // Any failure, a defect included, fails the job; otherwise it would stay running.
      if (Exit.isFailure(outcome)) {
        const failure = Cause.findError(outcome.cause);
        if (Result.isFailure(failure)) yield* Effect.logError("Runner crashed", outcome.cause);
        return yield* settle({
          type: "job.fail",
          jobId,
          error: Result.isSuccess(failure) ? failure.success.message : RUNNER_CRASHED,
        });
      }
      const result = yield* Ref.get(output);
      yield* settle(
        result === undefined
          ? { type: "job.fail", jobId, error: "The runner ended without a result." }
          : { type: "job.complete", jobId, output: result },
      );
    },
    (effect, jobId) => Effect.ensuring(effect, progress.finish(jobId)),
  );

  // Holds a worker slot per claimed row, so at most `OUTBOX_CONCURRENCY` rows are leased at once.
  const slots = yield* Semaphore.make(OUTBOX_CONCURRENCY);
  // Claiming and queueing a row happen together, so `drain` never sees a leased row that is not
  // queued yet.
  const claiming = yield* Semaphore.make(1);

  const handle: (effect: OutboxEffect) => Effect.Effect<void> = Effect.fn("EffectWorker.handle")(
    function* (effect: OutboxEffect) {
      switch (effect.type) {
        case "job.run": {
          yield* report({ type: "job.markStarted", jobId: effect.jobId });
          const job = yield* projections.getJob(effect.jobId).pipe(Effect.orDie);
          // Cancelled before it started: the decider ignored the start, so nothing runs.
          if (Option.isNone(job) || job.value.status !== "running") return;
          // A row handled again after a restart must not restart a job that is still running.
          yield* FiberMap.run(
            runningJobs,
            effect.jobId,
            rows.track(runJob(effect.jobId, effect.workspaceId, effect.input)),
            { onlyIfMissing: true },
          );
          return;
        }
        case "job.cancel":
          yield* FiberMap.remove(runningJobs, effect.jobId);
          return;
      }
    },
  );

  const processRow: (row: ClaimedEffect) => Effect.Effect<void> = Effect.fn(
    "EffectWorker.processRow",
  )(
    function* (row: ClaimedEffect) {
      const handled = yield* Effect.exit(handle(row.effect));
      if (Exit.isSuccess(handled)) {
        return yield* untilStored(`finish outbox row ${row.id}`, outbox.succeed(row.id, workerId));
      }
      // Handlers are idempotent, so a failed row runs again after a backoff, up to the cap.
      const error = Cause.pretty(handled.cause);
      yield* Effect.logWarning(
        `Outbox row ${row.id} failed (attempt ${row.attempt})`,
        handled.cause,
      );
      const retryLater = outbox.retryLater(
        row.id,
        workerId,
        error,
        Duration.toMillis(retryDelay(row.attempt - 1)),
      );
      if (row.attempt < MAX_OUTBOX_ATTEMPTS) {
        return yield* untilStored(`reschedule outbox row ${row.id}`, retryLater);
      }
      // A job whose row gives up fails with it, so it never stays queued without a reason. When
      // even that cannot be stored, the row keeps retrying and the job keeps its owner.
      if (row.effect.type === "job.run") {
        const settled = yield* Effect.exit(
          orchestrator.dispatch({
            type: "job.fail",
            jobId: row.effect.jobId,
            error: JOB_START_FAILED,
          }),
        );
        if (Exit.isFailure(settled)) {
          yield* Effect.logWarning(`Could not fail job ${row.effect.jobId}`, settled.cause);
          return yield* untilStored(`reschedule outbox row ${row.id}`, retryLater);
        }
      }
      yield* untilStored(`fail outbox row ${row.id}`, outbox.fail(row.id, workerId, error));
    },
    // The slot is free before the worker hears of it, or a full worker could miss its wake-up.
    (effect) => Effect.ensuring(effect, Effect.andThen(slots.release(1), outbox.notify)),
  );

  const rows = yield* makeDrainableWorker(processRow, { concurrency: OUTBOX_CONCURRENCY });

  /** Leases rows while a slot is free. False when every slot is taken. */
  const claimAvailable = claiming.withPermits(1)(
    Effect.gen(function* () {
      while (yield* slots.takeIfAvailable(1)) {
        const claimed = yield* outbox
          .claimNext(workerId)
          .pipe(Effect.onError(() => slots.release(1)));
        if (Option.isNone(claimed)) {
          yield* slots.release(1);
          return true;
        }
        if (!(yield* rows.enqueue(claimed.value))) yield* slots.release(1);
      }
      return false;
    }),
  );

  const untilClaimable = (next: Option.Option<number>) =>
    Effect.map(Clock.currentTimeMillis, (now) =>
      Option.match(next, {
        onNone: () => LIVENESS_POLL,
        onSome: (at) => Duration.min(LIVENESS_POLL, Duration.millis(Math.max(0, at - now))),
      }),
    );

  // A server that stopped while it held rows lost their handlers; they run again, idempotently.
  // A job that was running lost its runner. It cannot simply resume, so it is failed before new
  // work starts. Queued jobs still run.
  yield* outbox.requeueAbandoned.pipe(Effect.orDie);
  const stranded = yield* projections.listJobsWithStatus("running").pipe(Effect.orDie);
  yield* Effect.forEach(stranded, (job) =>
    report({ type: "job.fail", jobId: job.id, error: INTERRUPTED_BY_RESTART }),
  );

  yield* Effect.gen(function* () {
    while (true) {
      const claimed = yield* Effect.exit(claimAvailable);
      if (Exit.isFailure(claimed)) {
        yield* Effect.logError("Claiming outbox rows failed", claimed.cause);
        // Storage that just failed likely fails again at once; cool off instead of spinning.
        yield* Effect.sleep(CLAIM_FAILURE_COOLDOWN);
        continue;
      }
      // A finishing row notifies, so a full worker waits for that alone.
      if (!claimed.value) {
        yield* outbox.awaitAvailable;
        continue;
      }
      const next = yield* outbox.nextClaimableAt.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Reading the next outbox row failed", cause).pipe(
            Effect.as(Option.none<number>()),
          ),
        ),
      );
      yield* Effect.raceFirst(
        outbox.awaitAvailable,
        Effect.flatMap(untilClaimable(next), Effect.sleep),
      );
    }
  }).pipe(
    // Built inside startup's span; the claims of the server's lifetime must not join its trace.
    Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
    Effect.forkScoped,
  );

  const drain: Effect.Effect<void> = Effect.gen(function* () {
    while (true) {
      yield* claimAvailable;
      yield* rows.drain;
      const { running, next } = yield* claiming.withPermits(1)(
        Effect.all({
          running: outbox.runningCount(workerId),
          next: outbox.nextClaimableAt,
        }),
      );
      // Rows leased after `rows.drain` are queued by now; the next round waits for them.
      if (running > 0) continue;
      if (Option.isNone(next)) return;
      yield* Effect.flatMap(untilClaimable(next), Effect.sleep);
    }
  }).pipe(Effect.orDie);

  return EffectWorker.of({ drain });
});

export const layer = Layer.effect(EffectWorker, make);
