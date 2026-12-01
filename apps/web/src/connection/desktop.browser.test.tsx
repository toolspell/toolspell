import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";

import { createAppRouter } from "~/router";
import { connectTo, installDesktopBridge } from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

async function app(path: string) {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  await act(() => router.load());
  return <RouterProvider router={router} />;
}

it("shows the database upgrade while the desktop app's server starts, then the app", async () => {
  const environment = makeFakeEnvironment({
    credential: "bearer",
    policy: "desktop-managed-local",
  });
  using desktop = installDesktopBridge(environment);
  desktop.upgrade({ current: 2, total: 5 });
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app("/"), {
    router: false,
    initialValues: connectTo(environment, desktop.bridge),
  });
  await expect.element(screen.getByText("Upgrading the database (2 of 5)…")).toBeVisible();

  desktop.ready();
  await expect.element(screen.getByText("Docs site")).toBeVisible();
});

it("offers neither sign-out nor pairing links in the desktop app", async () => {
  const environment = makeFakeEnvironment({
    credential: "bearer",
    policy: "desktop-managed-local",
  });
  using desktop = installDesktopBridge(environment);
  desktop.ready();
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app("/settings"), {
    router: false,
    initialValues: connectTo(environment, desktop.bridge),
  });
  await expect.element(screen.getByRole("heading", { name: "Devices" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Sign out" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Create pairing link" }).query()).toBeNull();
});
