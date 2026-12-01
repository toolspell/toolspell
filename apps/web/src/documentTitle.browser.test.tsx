import {
  DOCS_WORKSPACE_ID,
  makeFakeEnvironment,
} from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { startDocumentTitle } from "~/documentTitle";
import { createAppRouter } from "~/router";
import { connectTo, installDesktopBridge } from "../test/fakeEnvironment";
import { act, render } from "../test/render";

it.each([
  {
    surface: "a browser",
    desktop: false,
    workspace: "Docs site - Toolspell",
    settings: "Settings - Toolspell",
  },
  { surface: "the desktop app", desktop: true, workspace: "Docs site", settings: "Settings" },
])("names the open page in $surface", async (row) => {
  const environment = makeFakeEnvironment({ credential: row.desktop ? "bearer" : "cookie" });
  using desktop = row.desktop ? installDesktopBridge(environment) : undefined;
  desktop?.ready();
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await act(() => router.load());
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(<RouterProvider router={router} />, {
    router: false,
    initialValues: connectTo(environment, desktop?.bridge),
  });
  using _title = { [Symbol.dispose]: startDocumentTitle(router, screen.registry) };
  expect(document.title).toBe("Toolspell");

  await act(() =>
    router.navigate({ to: "/workspaces/$workspaceId", params: { workspaceId: DOCS_WORKSPACE_ID } }),
  );
  await vi.waitFor(() => expect(document.title).toBe(row.workspace));
  environment.emit({ type: "workspace.renamed", workspaceId: DOCS_WORKSPACE_ID, name: "Docs" });
  await vi.waitFor(() => expect(document.title).toBe(row.workspace.replace("Docs site", "Docs")));

  await act(() => router.navigate({ to: "/settings" }));
  expect(document.title).toBe(row.settings);
});
