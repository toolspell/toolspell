import {
  DOCS_WORKSPACE_ID,
  makeFakeEnvironment,
} from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";

import { createAppRouter } from "~/router";
import { connectTo } from "../test/fakeEnvironment";
import { act, render } from "../test/render";

it("shows the list at once on the way back, from the subscription it kept meanwhile", async () => {
  const environment = makeFakeEnvironment();
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await act(() => router.load());
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(<RouterProvider router={router} />, {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByText("Docs site")).toBeVisible();

  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(screen.getByRole("heading", { name: "Settings" })).toBeVisible();
  expect(screen.getByText("Docs site").query()).toBeNull();
  environment.emit({
    type: "workspace.renamed",
    workspaceId: DOCS_WORKSPACE_ID,
    name: "Documentation",
  });

  await act(() => router.navigate({ to: "/" }));
  expect(screen.getByText(/^(Docs site|Documentation)$/).query()).not.toBeNull();
  await expect.element(screen.getByText("Documentation")).toBeVisible();
  expect(
    environment.record.subscriptions.filter(({ method }) => method === "workspaces.subscribe"),
  ).toEqual([{ method: "workspaces.subscribe" }]);
});
