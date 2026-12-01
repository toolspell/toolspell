import type { AtomCommandResult } from "@toolspell/client-runtime/state/command";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { InlineForm } from "./InlineForm";

const form = (onSubmit: (value: string) => Promise<AtomCommandResult<unknown, unknown>>) => (
  <InlineForm
    label="Job input"
    placeholder="Describe a job"
    submitLabel="Start job"
    onSubmit={onSubmit}
  />
);

describe("InlineForm", () => {
  it("submits on Enter, holds the button while pending, and clears on success", async () => {
    let finish = () => {};
    const onSubmit = vi.fn(
      () =>
        new Promise<AtomCommandResult<unknown, unknown>>(
          (resolve) => (finish = () => resolve(AsyncResult.success(undefined))),
        ),
    );
    await using screen = await render(form(onSubmit));
    const input = screen.getByRole("textbox", { name: "Job input" });
    const button = screen.getByRole("button", { name: "Start job" });

    await userEvent.type(input, "  build the docs {Enter}");
    await expect.element(button).toBeDisabled();
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("build the docs");

    finish();
    await expect.element(input).toHaveValue("");
    await expect.element(input).toHaveFocus();
  });

  it.each([
    {
      name: "fails",
      cause: Cause.fail({ message: "Workspace is archived" }),
      error: "Workspace is archived",
    },
    { name: "is aborted", cause: Cause.interrupt(), error: null },
    // A handler can still throw after its command, such as a navigation that fails.
    { name: "throws", cause: null, error: "Navigation failed" },
  ])("keeps the value when the submit $name, with its error if any", async (row) => {
    const onSubmit = vi.fn(() =>
      row.cause === null
        ? Promise.reject(new Error("Navigation failed"))
        : Promise.resolve(AsyncResult.failure(row.cause)),
    );
    await using screen = await render(form(onSubmit));
    using logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const input = screen.getByRole("textbox", { name: "Job input" });

    await userEvent.fill(input, "build the docs");
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));

    expect(onSubmit).toHaveBeenCalledOnce();
    await expect.element(screen.getByRole("button", { name: "Start job" })).toBeEnabled();
    await expect.element(input).toHaveValue("build the docs");
    if (row.error === null) expect(screen.getByRole("alert").query()).toBeNull();
    else await expect.element(screen.getByRole("alert")).toHaveTextContent(row.error);
    // Only a throw is a defect; a failed command was logged where it ran.
    expect(logged).toHaveBeenCalledTimes(row.cause === null ? 1 : 0);
  });
});
