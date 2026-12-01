import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { createAppRouter } from "~/router";

import { connectTo } from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

vi.mock(import("../branding.ts"), async (original) => ({
  ...(await original()),
  APP_VERSION: "1.2.0",
}));

async function app() {
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await act(() => router.load());
  return <RouterProvider router={router} />;
}

it.each([
  { server: "1.1.0", shown: true },
  { server: "1.2.0", shown: false },
  { server: "1.3.0", shown: false },
])("tells the user when the server ($server) is older than the app", async (row) => {
  const environment = makeFakeEnvironment({ serverVersion: row.server });
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app(), {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByText("Docs site")).toBeVisible();
  const notice = screen.getByRole("status", { name: "Version mismatch" });
  if (!row.shown) {
    expect(notice.query()).toBeNull();
    return;
  }
  await expect
    .element(notice.getByRole("paragraph"))
    .toHaveTextContent(
      "This app is version 1.2.0, the Toolspell server 1.1.0. Update the server to the same version.",
    );

  await userEvent.click(notice.getByRole("button", { name: "Dismiss" }));
  await expect.element(notice).not.toBeInTheDocument();
});
