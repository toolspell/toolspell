import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";

import { createAppRouter } from "~/router";
import { connectTo } from "../test/fakeEnvironment";
import { act, render } from "../test/render";

it("says why the device list could not load", async () => {
  const environment = makeFakeEnvironment();
  environment.breakMethod("auth.listSessions");
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/settings"] }));
  await act(() => router.load());
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(<RouterProvider router={router} />, {
    router: false,
    initialValues: connectTo(environment),
  });

  await expect
    .element(screen.getByText("The server hit an unexpected error. Its log has the details."))
    .toBeVisible();
});
