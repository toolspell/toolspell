// Each scenario mounts the real app on the workspace page against a fake environment, streams
// events over its wire, asserts the render budgets, and writes the counts for
// scripts/render-metrics.ts through writeRenderReport.
import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { JobId, WorkspaceId, type DomainEvent, type Job } from "@toolspell/contracts";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import { atoms } from "~/client";
import { createAppRouter } from "~/router";
import { connectTo } from "./fakeEnvironment";
import { startCounting, stopCounting } from "./renderCounter";
import { act, render } from "./render";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts for the renders project; a no-op outside render-metrics.ts. */
    writeRenderReport: (scenario: string, json: string) => Promise<void>;
  }
}

const WORKSPACE_ID = WorkspaceId.make("workspace-renders");
const OTHER_WORKSPACE_ID = WorkspaceId.make("workspace-other");
const RUNNING_JOB_ID = JobId.make("job-0");
const JOB_COUNT = 20;
const PROGRESS_EVENTS = 30;
const RENAMES = 10;
const SETTLED = ["succeeded", "failed", "cancelled", "queued"] as const;

const settle = (jobId: JobId, status: Job["status"], index: number): ReadonlyArray<DomainEvent> => {
  const workspaceId = WORKSPACE_ID;
  switch (status) {
    case "succeeded":
      return [
        { type: "job.started", jobId, workspaceId },
        { type: "job.succeeded", jobId, workspaceId, output: `Indexed ${index * 10} pages` },
      ];
    case "failed":
      return [{ type: "job.failed", jobId, workspaceId, error: "Runner exited with code 1" }];
    case "cancelled":
      return [{ type: "job.cancelled", jobId, workspaceId }];
    case "running":
      return [{ type: "job.started", jobId, workspaceId }];
    case "queued":
      return [];
  }
};

/** The page's workspace with one running job (`job-0`) among settled and queued ones. */
const seed: ReadonlyArray<DomainEvent> = [
  { type: "workspace.created", workspaceId: WORKSPACE_ID, name: "Render scenarios" },
  { type: "workspace.created", workspaceId: OTHER_WORKSPACE_ID, name: "Other" },
  ...Array.from({ length: JOB_COUNT }, (_, index) => {
    const jobId = JobId.make(`job-${index}`);
    const status = index === 0 ? "running" : SETTLED[index % SETTLED.length]!;
    return [
      {
        type: "job.queued",
        jobId,
        workspaceId: WORKSPACE_ID,
        input: `Job ${index}: index the documentation`,
      } satisfies DomainEvent,
      ...settle(jobId, status, index),
    ];
  }).flat(),
];

// Routes load their components lazily; loading before the mount keeps that out of the count.
async function workspacePage() {
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/workspaces/${WORKSPACE_ID}`] }),
  );
  await act(() => router.load());
  return <RouterProvider router={router} />;
}

async function report(scenario: string) {
  await act(() => {});
  const counts = stopCounting();
  await commands.writeRenderReport(scenario, JSON.stringify(counts));
  return counts;
}

it("mount-workspace", async () => {
  const environment = makeFakeEnvironment({ seed });
  const page = await workspacePage();
  startCounting();
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(page, {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByText("Job 0: index the documentation")).toBeVisible();
  expect(screen.getByRole("listitem").elements()).toHaveLength(JOB_COUNT);
  await report("mount-workspace");
});

it("stream-job-progress", async () => {
  const environment = makeFakeEnvironment({ seed });
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await workspacePage(), {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByText("Job 0: index the documentation")).toBeVisible();

  startCounting();
  for (let step = 1; step <= PROGRESS_EVENTS; step++) {
    environment.emit({
      type: "job.progressed",
      jobId: RUNNING_JOB_ID,
      workspaceId: WORKSPACE_ID,
      progress: step * 3,
      message: `Indexed page ${step}`,
    });
    await expect.element(screen.getByText(`Indexed page ${step}`, { exact: true })).toBeVisible();
  }
  const counts = await report("stream-job-progress");
  // Only the running job's row renders, once per event; the other rows keep their render.
  expect(counts.components.JobRow).toBe(PROGRESS_EVENTS);
});

it("rename-another-workspace", async () => {
  const environment = makeFakeEnvironment({ seed });
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await workspacePage(), {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByText("Job 0: index the documentation")).toBeVisible();

  const otherName = () =>
    AsyncResult.value(screen.registry.get(atoms.workspacesAtom)).pipe(
      Option.flatMapNullishOr(({ workspaces }) =>
        workspaces.find((workspace) => workspace.id === OTHER_WORKSPACE_ID),
      ),
      Option.map((workspace) => workspace.name),
    );
  startCounting();
  for (let step = 1; step <= RENAMES; step++) {
    environment.emit({
      type: "workspace.renamed",
      workspaceId: OTHER_WORKSPACE_ID,
      name: `Other ${step}`,
    });
    // Nothing on this page shows the other workspace, so the wait reads the view.
    await vi.waitFor(() => expect(otherName()).toEqual(Option.some(`Other ${step}`)));
    await act(() => {});
  }
  const counts = await report("rename-another-workspace");
  // The page reads the workspace list for its title; none of its jobs changed.
  expect(counts.components.WorkspacePage).toBe(RENAMES);
  expect(counts.components.JobRow).toBeUndefined();
});
