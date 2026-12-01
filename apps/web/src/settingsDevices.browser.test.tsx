import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { createAppRouter } from "~/router";
import { connectTo } from "../test/fakeEnvironment";
import { act, render } from "../test/render";

async function settings() {
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/settings"] }));
  await act(() => router.load());
  // The app brings its own router; the helper's test router would replace the route tree.
  return <RouterProvider router={router} />;
}

it("says why the device list could not load", async () => {
  const environment = makeFakeEnvironment();
  environment.breakMethod("auth.listSessions");
  await using screen = await render(await settings(), {
    router: false,
    initialValues: connectTo(environment),
  });

  await expect
    .element(screen.getByText("The server hit an unexpected error. Its log has the details."))
    .toBeVisible();
});

it("creates a pairing link that opens this page's origin", async () => {
  const environment = makeFakeEnvironment();
  await using screen = await render(await settings(), {
    router: false,
    initialValues: connectTo(environment),
  });

  await userEvent.click(screen.getByRole("button", { name: "Create pairing link" }));
  await expect
    .element(screen.getByText(`${window.location.origin}/pair#token=`, { exact: false }))
    .toBeVisible();
});

it("offers no pairing link on a server whose policy takes none", async () => {
  const environment = makeFakeEnvironment({
    credential: "bearer",
    policy: "desktop-managed-local",
  });
  await using screen = await render(await settings(), {
    router: false,
    initialValues: connectTo(environment),
  });

  await expect.element(screen.getByRole("heading", { name: "Devices" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Create pairing link" }).query()).toBeNull();
  expect(environment.record.pairingGrants).toBe(0);
});
