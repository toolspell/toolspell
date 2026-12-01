import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopUncaughtErrors from "./DesktopUncaughtErrors.ts";

const listeners = () => process.listeners("uncaughtException");

it.effect.each([
  // The error goes in the cause, where its stack survives, not in an annotation.
  { background: true, logged: ['Uncaught exception. cause=boom ["component"]'] },
  // Electron's own dialog reports it to the person at the screen.
  { background: false, logged: [] },
])("background $background: uncaught exceptions go to the log", ({ background, logged }) =>
  Effect.gen(function* () {
    const before = listeners();
    const messages: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const uncaught = yield* DesktopUncaughtErrors.DesktopUncaughtErrors;
      const added = listeners().filter((listener) => !before.includes(listener));
      assert.strictEqual(added.length, background ? 1 : 0);
      yield* uncaught.reportToLog;
      for (const listener of added) listener(new Error("boom"), "uncaughtException");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          DesktopUncaughtErrors.layer.pipe(
            Layer.provide(DesktopEnvironment.layerTest({ background })),
            Layer.provide(NodeServices.layer),
          ),
          Logger.layer(
            [
              Logger.make(({ message, cause, fiber }) => {
                const squashed = Cause.squash(cause);
                const keys = Object.keys(fiber.getRef(References.CurrentLogAnnotations));
                messages.push(
                  `${Array.isArray(message) ? message[0] : message} cause=${squashed instanceof Error ? squashed.message : "none"} ${JSON.stringify(keys)}`,
                );
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      ),
    );
    assert.deepStrictEqual(messages, logged);
    assert.deepStrictEqual(listeners(), before);
  }),
);
