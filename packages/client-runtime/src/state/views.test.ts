import { assert, describe, it } from "@effect/vitest";
import { EventSequence, JobId, WorkspaceId, type EventEnvelope } from "@toolspell/contracts";

import { applyJobsItem, applyWorkspacesItem, emptyJobsView, emptyWorkspacesView } from "./views.ts";

const workspaceId = WorkspaceId.make("w1");
const jobId = JobId.make("j1");
const at = (sequence: number, event: EventEnvelope["event"]): EventEnvelope => ({
  sequence: EventSequence.make(sequence),
  occurredAt: sequence,
  event,
});

// Views keep their identity when nothing changed, and rows keep theirs unless their own
// event changed them, so a replay after a reconnect re-renders nothing.
describe("applyJobsItem", () => {
  it("skips events a resumed stream replays at or below the cursor", () => {
    const loaded = applyJobsItem(emptyJobsView(workspaceId), {
      type: "snapshot",
      sequence: EventSequence.make(1),
      workspaceId,
      jobs: [],
    });
    const other = JobId.make("j2");
    const queued = at(2, { type: "job.queued", jobId, workspaceId, input: "go" });
    const queuedOther = at(3, { type: "job.queued", jobId: other, workspaceId, input: "wait" });
    const started = at(4, { type: "job.started", jobId, workspaceId });
    const once = applyJobsItem(loaded, { type: "events", events: [queued, queuedOther] });
    const twice = applyJobsItem(once, { type: "events", events: [queued, queuedOther, started] });

    assert.strictEqual(applyJobsItem(twice, { type: "events", events: [queued, started] }), twice);
    assert.strictEqual(applyJobsItem(twice, { type: "events", events: [] }), twice);
    const unknown = at(5, { type: "job.started", jobId: JobId.make("gone"), workspaceId });
    assert.strictEqual(applyJobsItem(twice, { type: "events", events: [unknown] }), twice);
    assert.strictEqual(twice.sequence, 4);
    assert.deepStrictEqual(
      twice.jobs.map((job) => job.status),
      ["running", "queued"],
    );
    assert.strictEqual(twice.jobs[1], once.jobs[1]);
  });

  it("applies progress to unsettled jobs and keeps the cursor", () => {
    const view = applyJobsItem(emptyJobsView(workspaceId), {
      type: "events",
      events: [
        at(1, { type: "job.queued", jobId, workspaceId, input: "go" }),
        at(2, { type: "job.queued", jobId: JobId.make("done"), workspaceId, input: "go" }),
        at(3, { type: "job.cancelled", jobId: JobId.make("done"), workspaceId }),
      ],
    });
    const progressed = applyJobsItem(view, {
      type: "progress",
      updates: [
        { jobId, progress: 30, message: "Step 1" },
        { jobId: JobId.make("done"), progress: 90, message: null },
      ],
    });
    assert.strictEqual(progressed.sequence, view.sequence);
    assert.deepStrictEqual(
      progressed.jobs.map((job) => [job.progress, job.message]),
      [
        [30, "Step 1"],
        [0, null],
      ],
    );
    assert.strictEqual(progressed.jobs[1], view.jobs[1]);
    const again = applyJobsItem(progressed, {
      type: "progress",
      updates: [{ jobId, progress: 30, message: "Step 1" }],
    });
    assert.strictEqual(again, progressed);
  });

  // A paged resume can deliver a job's events after its progress, and a snapshot carries the
  // projection's progress, which frames never reach.
  it("keeps progress that arrives before its job, and across a snapshot", () => {
    const early = JobId.make("early");
    const done = JobId.make("done");
    const cancelled = JobId.make("cancelled");
    const progress = (updates: ReadonlyArray<[JobId, number, string | null]>) => ({
      type: "progress" as const,
      updates: updates.map(([id, value, message]) => ({ jobId: id, progress: value, message })),
    });
    const projected = (id: JobId, status: "running" | "succeeded") => ({
      id,
      workspaceId,
      input: "go",
      status,
      progress: status === "running" ? 0 : 100,
      message: null,
      output: null,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    });
    const ahead = applyJobsItem(
      emptyJobsView(workspaceId),
      progress([
        [jobId, 40, "Half"],
        [cancelled, 10, null],
      ]),
    );
    const paged = applyJobsItem(ahead, {
      type: "events",
      events: [
        at(1, { type: "job.queued", jobId, workspaceId, input: "go" }),
        at(2, { type: "job.started", jobId, workspaceId }),
        at(3, { type: "job.queued", jobId: cancelled, workspaceId, input: "go" }),
        at(4, { type: "job.cancelled", jobId: cancelled, workspaceId }),
      ],
    });
    assert.deepStrictEqual(
      paged.jobs.map((job) => [job.id, job.progress, job.message]),
      [
        [jobId, 40, "Half"],
        ["cancelled", 0, null],
      ],
    );

    const beforeSnapshot = applyJobsItem(
      paged,
      progress([
        [early, 20, "Early"],
        [done, 50, null],
      ]),
    );
    const snapshot = applyJobsItem(beforeSnapshot, {
      type: "snapshot",
      sequence: EventSequence.make(9),
      workspaceId,
      jobs: [
        projected(jobId, "running"),
        projected(early, "running"),
        projected(done, "succeeded"),
      ],
    });
    assert.deepStrictEqual(
      snapshot.jobs.map((job) => [job.id, job.progress, job.message]),
      [
        [jobId, 40, "Half"],
        [early, 20, "Early"],
        [done, 100, null],
      ],
    );
    // Held only until its job shows up, so nothing stays behind.
    assert.strictEqual(snapshot.earlyProgress.size, 0);

    // A snapshot behind the cursor is another history (a replaced database): nothing carries over.
    const ghost = JobId.make("ghost");
    const rewound = applyJobsItem(applyJobsItem(snapshot, progress([[ghost, 70, "Ghost"]])), {
      type: "snapshot",
      sequence: EventSequence.make(2),
      workspaceId,
      jobs: [projected(jobId, "running"), projected(done, "running"), projected(ghost, "running")],
    });
    assert.deepStrictEqual(
      rewound.jobs.map((job) => [job.id, job.progress, job.message]),
      [
        [jobId, 0, null],
        [done, 0, null],
        [ghost, 0, null],
      ],
    );
    assert.strictEqual(rewound.earlyProgress.size, 0);
  });

  it("holds the newest progress of unknown jobs, up to a bound", () => {
    const updates = Array.from({ length: 300 }, (_, index) => ({
      jobId: JobId.make(`held-${index}`),
      progress: 1,
      message: null,
    }));
    const held = applyJobsItem(emptyJobsView(workspaceId), { type: "progress", updates });
    assert.strictEqual(held.earlyProgress.size, 256);
    assert.isFalse(held.earlyProgress.has(JobId.make("held-43")));
    assert.isTrue(held.earlyProgress.has(JobId.make("held-44")));
    assert.isTrue(held.earlyProgress.has(JobId.make("held-299")));
  });
});

describe("applyWorkspacesItem", () => {
  it("keeps the view and untouched workspaces when events change nothing", () => {
    const other = WorkspaceId.make("w2");
    const created = applyWorkspacesItem(emptyWorkspacesView, {
      type: "events",
      events: [
        at(1, { type: "workspace.created", workspaceId, name: "One" }),
        at(2, { type: "workspace.created", workspaceId: other, name: "Two" }),
      ],
    });
    const renamed = at(3, { type: "workspace.renamed", workspaceId: other, name: "Second" });
    const next = applyWorkspacesItem(created, { type: "events", events: [renamed] });

    assert.strictEqual(next.workspaces[0], created.workspaces[0]);
    assert.strictEqual(next.workspaces[1]?.name, "Second");
    assert.strictEqual(applyWorkspacesItem(next, { type: "events", events: [renamed] }), next);
  });
});
