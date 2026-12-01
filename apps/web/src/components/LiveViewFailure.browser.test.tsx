import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";

import { createAppRouter } from "~/router";
import { connectTo } from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

it("shows why a list that never loaded failed, not a skeleton or a reconnect", async () => {
  const environment = makeFakeEnvironment();
  environment.breakMethod("workspaces.subscribe");
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await act(() => router.load());
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(<RouterProvider router={router} />, {
    router: false,
    initialValues: connectTo(environment),
  });

  await expect
    .element(
      screen
        .getByRole("alert")
        .getByText("The server hit an unexpected error. Its log has the details."),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  expect(screen.getByRole("status", { name: "Loading" }).query()).toBeNull();
  expect(screen.getByText("Reconnecting…").query()).toBeNull();
});
