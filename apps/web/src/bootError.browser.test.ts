import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { APP_VERSION } from "./branding.ts";
import { showBootError } from "./bootError.ts";

const TOKEN = "pairing-token-secret-sentinel";

/** The page's root, as index.html has it, until disposed. */
const pageRoot = () => {
  const root = Object.assign(document.createElement("div"), { id: "root" });
  document.body.append(root);
  return { [Symbol.dispose]: () => root.remove() };
};

it("shows why the app could not start, with a report to copy that carries no tokens", async () => {
  using _root = pageRoot();
  using _log = vi.spyOn(console, "error").mockImplementation(() => {});
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const cause = new Error(
    `GET http://192.168.1.20:3883/api/pair#token=${TOKEN} failed after https://toolspell.test/chunk.js?${TOKEN}#retry:12:5 (see #3)`,
  );

  showBootError(new Error("The app could not load", { cause }));

  await expect
    .element(page.getByRole("heading", { name: "Toolspell could not start" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Copy error report" }));
  await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();

  const report = String(writeText.mock.calls[0]?.[0]);
  expect(report).toContain("Error: The app could not load\n    at ");
  expect(report).toContain("Caused by: Error: GET /api/pair failed after /chunk.js:12:5 (see #3)");
  expect(report).toContain(`Version: Toolspell ${APP_VERSION}`);
  expect(report).toContain(`Path: ${window.location.pathname}`);
  expect(report).not.toContain(TOKEN);
  expect(report).not.toContain("192.168.1.20");
  expect(document.getElementById("boot-error-report")?.textContent).toBe(report);
});
