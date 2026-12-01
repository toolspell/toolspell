import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { isSecretName, launch, settings } from "./config.ts";

describe("config definitions", () => {
  // The lint rule sees `Config.String("X")` calls, not the constructors this table passes around.
  it.effect("reads every secret-shaped name as Config.Redacted", () =>
    Effect.gen(function* () {
      const secrets = Object.entries({ ...settings, ...launch }).filter(([name]) =>
        isSecretName(name),
      );
      assert.isAbove(secrets.length, 0);
      for (const [name, config] of secrets) {
        const value = yield* config.parse(ConfigProvider.fromUnknown({ [name]: "x" }));
        assert.isTrue(Redacted.isRedacted(value), `${name} must use Config.Redacted`);
      }
    }),
  );
});
