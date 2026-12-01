import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { isAtomCommandInterrupted, runAtomCommand, type AtomCommand } from "./command.ts";

class SaveRefusedError extends Schema.TaggedError<SaveRefusedError>()("SaveRefusedError", {
  message: Schema.String,
}) {}

const SECRET = "token-secret-sentinel";

describe("runAtomCommand", () => {
  it.each([
    { name: "success", run: Effect.succeed(1), outcome: "Success", warn: 0, error: 0 },
    {
      name: "failure",
      run: Effect.fail(new SaveRefusedError({ message: SECRET })),
      outcome: "Failure",
      warn: 1,
      error: 0,
    },
    { name: "defect", run: Effect.die(new Error(SECRET)), outcome: "Failure", warn: 0, error: 1 },
  ])("settles a $name into a result and logs it by kind", async (row) => {
    const reporter = { warn: vi.fn(), error: vi.fn() };
    const command: AtomCommand<void, number, SaveRefusedError> = {
      label: "test.save",
      run: () => row.run,
    };

    const result = await runAtomCommand(AtomRegistry.make(), command, undefined, {}, reporter);

    expect(result._tag).toBe(row.outcome);
    expect(reporter.warn).toHaveBeenCalledTimes(row.warn);
    expect(reporter.error).toHaveBeenCalledTimes(row.error);
    const logged = [...reporter.warn.mock.calls, ...reporter.error.mock.calls];
    for (const [message] of logged) expect(message).toMatch(/^\[command\] test\.save /);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it("settles an aborted run as an interrupt, which is no failure to log", async () => {
    const reporter = { warn: vi.fn(), error: vi.fn() };
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const command: AtomCommand<void, never, never> = {
      label: "test.wait",
      run: () => Effect.andThen(Effect.sync(started.resolve), Effect.never),
    };

    const pending = runAtomCommand(
      AtomRegistry.make(),
      command,
      undefined,
      { signal: controller.signal },
      reporter,
    );
    await started.promise;
    controller.abort();
    const result = await pending;

    expect(AsyncResult.isFailure(result) && isAtomCommandInterrupted(result)).toBe(true);
    expect(reporter.warn).not.toHaveBeenCalled();
    expect(reporter.error).not.toHaveBeenCalled();
  });
});
