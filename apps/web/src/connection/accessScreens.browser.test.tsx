import {
  makeFakeEnvironment,
  type FakeEnvironmentOptions,
} from "@toolspell/client-runtime/testing/fakeEnvironment";
import { PROTOCOL_VERSION } from "@toolspell/contracts";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { createAppRouter } from "~/router";
import { connectTo } from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

async function app() {
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await act(() => router.load());
  return <RouterProvider router={router} />;
}

it.each([
  {
    name: "a server on a newer protocol",
    options: { protocolVersion: PROTOCOL_VERSION + 1 },
    heading: "This app is out of date",
  },
  {
    name: "a server on the previous protocol",
    options: { protocolVersion: PROTOCOL_VERSION - 1 },
    heading: "This app is out of date",
  },
  { name: "an unpaired browser", options: { paired: false }, heading: "Pair this browser" },
  {
    name: "an unpaired browser at the desktop app's server",
    options: { paired: false, policy: "desktop-managed-local" },
    heading: "Open Toolspell from the desktop app",
  },
] satisfies ReadonlyArray<{
  name: string;
  options: FakeEnvironmentOptions;
  heading: string;
}>)("shows $name what to do", async ({ options, heading }) => {
  const environment = makeFakeEnvironment(options);
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app(), {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByRole("heading", { name: heading })).toBeVisible();
});

it("sends a browser whose session was revoked to pairing", async () => {
  const environment = makeFakeEnvironment();
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app(), {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByText("Docs site")).toBeVisible();

  environment.revokeClientSession();
  await expect.element(screen.getByRole("heading", { name: "Pair this browser" })).toBeVisible();
});

it("keeps the data on screen and says it is reconnecting while the server is down", async () => {
  const environment = makeFakeEnvironment();
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app(), {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByText("Docs site")).toBeVisible();

  environment.goOffline();
  await expect.element(screen.getByRole("status").getByText("Reconnecting…")).toBeVisible();
  await expect.element(screen.getByText("Docs site")).toBeVisible();
  expect(screen.getByRole("alert").query()).toBeNull();
});

it("connects once the browser was paired in another tab and the user tries again", async () => {
  const environment = makeFakeEnvironment({ paired: false });
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(await app(), {
    router: false,
    initialValues: connectTo(environment),
  });
  await expect.element(screen.getByRole("heading", { name: "Pair this browser" })).toBeVisible();

  environment.pairInAnotherTab();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByText("Docs site")).toBeVisible();
});
