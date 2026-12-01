import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { APP_VERSION } from "~/branding";

import { render } from "../../test/render";
import { RouteError } from "./RouteFallbacks";

const SECRET = "ticket-secret-sentinel";

it("reports a route's error with the version and path, and copies it without tokens", async () => {
  const cause = new Error(`Socket closed: ws://toolspell.test/ws?ticket=${SECRET}`);
  const error = new Error("Could not open the workspace", { cause });
  await using screen = await render(<RouteError error={error} reset={() => {}} />, {
    router: `/workspaces/workspace-docs?ticket=${SECRET}#token=${SECRET}`,
  });
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();

  await expect.element(screen.getByText("Could not open the workspace")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Copy error report" }));
  await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();

  const report = String(writeText.mock.calls[0]?.[0]);
  expect(report).toContain("Error: Could not open the workspace\n    at ");
  expect(report).toContain("Caused by: Error: Socket closed: /ws");
  expect(report).toContain(`Version: Toolspell ${APP_VERSION}`);
  expect(report).toContain("Path: /workspaces/workspace-docs\n");
  expect(report).not.toContain(SECRET);
  expect(screen.getByRole("region", { name: "Error report" }).element().textContent).toBe(report);
});
