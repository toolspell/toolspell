import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { atoms } from "~/client";
import { Toaster } from "~/components/ui/toast";

import { render } from "../../test/render";
import { startSlowRequestToasts } from "./SlowRequestToasts";

it("warns once while requests wait too long, and goes when they are answered or dismissed", async () => {
  // Only the toast host renders; nothing here navigates.
  await using screen = await render(<Toaster />, { router: false });
  using _toasts = { [Symbol.dispose]: startSlowRequestToasts(screen.registry) };
  const slow = (startedAt: number) => ({ method: "commands.dispatch" as const, startedAt });

  screen.registry.set(atoms.slowRequestsAtom, [slow(1)]);
  await expect.element(page.getByText("The server is slow to answer")).toBeVisible();
  await expect
    .element(page.getByText("1 request is waiting longer than 15 seconds for the server."))
    .toBeVisible();

  screen.registry.set(atoms.slowRequestsAtom, [slow(1), slow(2)]);
  await expect
    .element(page.getByText("2 requests are waiting longer than 15 seconds for the server."))
    .toBeVisible();
  expect(page.getByText("The server is slow to answer").all()).toHaveLength(1);

  // Dismissed while requests still wait, the next change warns again.
  // The close button joins the accessibility tree once the toasts expand, as on hover.
  await userEvent.hover(page.getByRole("dialog"));
  await userEvent.click(page.getByRole("button", { name: "Dismiss" }));
  await expect.element(page.getByText("The server is slow to answer")).not.toBeInTheDocument();
  screen.registry.set(atoms.slowRequestsAtom, [slow(1), slow(2), slow(3)]);
  await expect
    .element(page.getByText("3 requests are waiting longer than 15 seconds for the server."))
    .toBeVisible();

  screen.registry.set(atoms.slowRequestsAtom, []);
  await expect.element(page.getByText("The server is slow to answer")).not.toBeInTheDocument();
});
