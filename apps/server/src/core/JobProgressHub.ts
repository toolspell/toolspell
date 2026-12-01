// Adapted from T3 Code (MIT): apps/server/src/orchestration-v2/CommandOutputHub.ts.
import type { JobId, JobProgressFrame, JobProgressUpdate, WorkspaceId } from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

// Progress bypasses the event log: a runner may report many times a second, and an event plus a
// transaction per report would grow the log and wake every subscriber for a value only the latest
// of matters. Only running jobs are held, so memory follows the jobs, not the report rate.

/** Fastest a subscriber receives frames while progress flows. */
const PROGRESS_FRAME_INTERVAL_MILLIS = 100;

interface Subscriber {
  /** Each job's latest update since the last frame, so a slow reader gets one per job. */
  readonly pending: Map<JobId, JobProgressUpdate>;
  readonly wake: Queue.Queue<void>;
}

export interface JobProgressHubShape {
  readonly report: (workspaceId: WorkspaceId, update: JobProgressUpdate) => Effect.Effect<void>;
  /** Forgets a job that stopped running; its final state is in the event log. */
  readonly finish: (jobId: JobId) => Effect.Effect<void>;
  /** The workspace's running jobs' current progress first, then coalesced changes. */
  readonly subscribe: (workspaceId: WorkspaceId) => Stream.Stream<JobProgressFrame>;
}

export class JobProgressHub extends Context.Service<JobProgressHub, JobProgressHubShape>()(
  "toolspell/core/JobProgressHub",
) {}

const make = Effect.sync(() => {
  const latest = new Map<JobId, { readonly workspaceId: WorkspaceId; update: JobProgressUpdate }>();
  const subscribers = new Map<WorkspaceId, Set<Subscriber>>();

  const report: JobProgressHubShape["report"] = (workspaceId, update) =>
    Effect.suspend(() => {
      latest.set(update.jobId, { workspaceId, update });
      return Effect.forEach(
        subscribers.get(workspaceId) ?? [],
        (subscriber) => {
          subscriber.pending.set(update.jobId, update);
          return Queue.offer(subscriber.wake, undefined);
        },
        { discard: true },
      );
    });

  const finish: JobProgressHubShape["finish"] = (jobId) =>
    Effect.sync(() => {
      const entry = latest.get(jobId);
      if (entry === undefined) return;
      latest.delete(jobId);
      for (const subscriber of subscribers.get(entry.workspaceId) ?? []) {
        subscriber.pending.delete(jobId);
      }
    });

  const subscribe: JobProgressHubShape["subscribe"] = (workspaceId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscriber: Subscriber = { pending: new Map(), wake: yield* Queue.sliding<void>(1) };
        const workspaceSubscribers = subscribers.get(workspaceId) ?? new Set<Subscriber>();
        workspaceSubscribers.add(subscriber);
        subscribers.set(workspaceId, workspaceSubscribers);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            workspaceSubscribers.delete(subscriber);
            if (workspaceSubscribers.size === 0) subscribers.delete(workspaceId);
          }),
        );
        for (const [jobId, entry] of latest) {
          if (entry.workspaceId === workspaceId) subscriber.pending.set(jobId, entry.update);
        }
        if (subscriber.pending.size > 0) yield* Queue.offer(subscriber.wake, undefined);

        let lastFrameAt: number | undefined;
        const nextFrame = Effect.gen(function* () {
          while (true) {
            yield* Queue.take(subscriber.wake);
            const now = yield* Clock.currentTimeMillis;
            if (lastFrameAt !== undefined && now - lastFrameAt < PROGRESS_FRAME_INTERVAL_MILLIS) {
              yield* Effect.sleep(PROGRESS_FRAME_INTERVAL_MILLIS - (now - lastFrameAt));
            }
            // A job that finished meanwhile leaves nothing to send.
            if (subscriber.pending.size === 0) continue;
            lastFrameAt = yield* Clock.currentTimeMillis;
            const updates = [...subscriber.pending.values()];
            subscriber.pending.clear();
            return { type: "progress", updates } satisfies JobProgressFrame;
          }
        });
        return Stream.fromEffectRepeat(nextFrame);
      }),
    );

  return JobProgressHub.of({ report, finish, subscribe });
});

export const layer = Layer.effect(JobProgressHub, make);
