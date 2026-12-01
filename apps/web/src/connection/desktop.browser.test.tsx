import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createAppRouter } from "~/router";
import { connectTo, installDesktopBridge } from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

async function app(path: string) {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  await act(() => router.load());
  return <RouterProvider router={router} />;
}

it("shows the database upgrade while the desktop app's server starts, then the app", async () => {
  const environment = makeFakeEnvironment({ credential: "bearer" });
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

it.each([
  {
    name: "the server itself",
    webBaseUrl: undefined,
    link: /^http:\/\/toolspell\.test\/pair#token=/,
  },
  {
    name: "Vite in development",
    webBaseUrl: "http://127.0.0.1:5733/",
    link: /^http:\/\/127\.0\.0\.1:5733\/pair#token=/,
  },
])("offers no sign-out in the desktop app, and links other devices to $name", async (row) => {
  const environment = makeFakeEnvironment({ credential: "bearer" });
  using desktop = installDesktopBridge(
    environment,
    row.webBaseUrl === undefined ? {} : { webBaseUrl: row.webBaseUrl },
  );
  desktop.ready();
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app("/settings"), {
    router: false,
    initialValues: connectTo(environment, desktop.bridge),
  });
  await expect.element(screen.getByRole("heading", { name: "Devices" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Sign out" }).query()).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Create pairing link" }));
  await expect.element(screen.getByText(row.link)).toBeVisible();
});

it("creates no pairing link while the desktop app's server restarts", async () => {
  const environment = makeFakeEnvironment({ credential: "bearer" });
  using desktop = installDesktopBridge(environment);
  desktop.ready();
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app("/settings"), {
    router: false,
    initialValues: connectTo(environment, desktop.bridge),
  });
  await expect.element(screen.getByRole("heading", { name: "Devices" })).toBeVisible();

  desktop.restarting();
  await userEvent.click(screen.getByRole("button", { name: "Create pairing link" }));
  await expect
    .element(page.getByText("The Toolspell server is restarting. Try again in a moment."))
    .toBeVisible();
  expect(environment.record.pairingGrants).toBe(0);
});
