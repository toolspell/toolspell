import type { AtomCommand } from "@toolspell/client-runtime/state/command";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { Button } from "~/components/ui/button";
import { Toaster } from "~/components/ui/toast";

import { render } from "../../test/render";
import { useAction } from "./useAction";

function SaveButton({
  command,
  signal,
}: {
  readonly command: AtomCommand<void, string, unknown>;
  readonly signal: AbortSignal;
}) {
  const save = useAction(command, "Could not save");
  return (
    <Button disabled={save.pending} onClick={() => save.run(undefined, { signal })}>
      Save
    </Button>
  );
}

const DEFECT = "The server hit an unexpected error. Its log has the details.";

it.each([
  { name: "success", end: Effect.succeed("saved"), toast: null, log: null },
  {
    name: "failure",
    end: Effect.fail({ _tag: "SaveRefusedError", message: "Workspace is archived" }),
    toast: "Workspace is archived",
    log: "warn",
  },
  { name: "defect", end: Effect.die(new Error(DEFECT)), toast: DEFECT, log: "error" },
  { name: "abort", end: null, toast: null, log: null },
] as const)("holds the button while it runs, then settles a $name", async (row) => {
  let release = () => {};
  const command: AtomCommand<void, string, unknown> = {
    label: "test.save",
    run: () =>
      Effect.callback<void>((resume) => {
        release = () => resume(Effect.void);
      }).pipe(Effect.andThen(row.end ?? Effect.never)),
  };
  const controller = new AbortController();
  // A bare hook probe; nothing here navigates.
  await using screen = await render(
    <>
      <SaveButton command={command} signal={controller.signal} />
      <Toaster />
    </>,
    { router: false },
  );
  using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  using error = vi.spyOn(console, "error").mockImplementation(() => {});
  const button = screen.getByRole("button", { name: "Save" });

  await userEvent.click(button);
  await expect.element(button).toBeDisabled();

  if (row.end === null) controller.abort();
  else release();
  await expect.element(button).toBeEnabled();
  if (row.toast === null) {
    expect(page.getByText("Could not save").query()).toBeNull();
  } else {
    await expect.element(page.getByText("Could not save")).toBeVisible();
    await expect.element(page.getByText(row.toast)).toBeVisible();
  }
  expect(warn).toHaveBeenCalledTimes(row.log === "warn" ? 1 : 0);
  expect(error).toHaveBeenCalledTimes(row.log === "error" ? 1 : 0);
});
