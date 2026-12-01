// Adapted from T3 Code (MIT): apps/server/src/auth/EnvironmentAuthPolicy.test.ts.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as EnvironmentAuthPolicy from "./EnvironmentAuthPolicy.ts";

describe("auth policy", () => {
  it.effect.each([
    { mode: "web", host: "127.0.0.1", policy: "loopback-browser", bootstrap: ["one-time-token"] },
    { mode: "web", host: "localhost", policy: "loopback-browser", bootstrap: ["one-time-token"] },
    { mode: "web", host: "[::1]", policy: "loopback-browser", bootstrap: ["one-time-token"] },
    { mode: "web", host: "127.0.0.2", policy: "loopback-browser", bootstrap: ["one-time-token"] },
    { mode: "web", host: "0.0.0.0", policy: "remote-reachable", bootstrap: ["one-time-token"] },
    { mode: "web", host: "", policy: "remote-reachable", bootstrap: ["one-time-token"] },
    { mode: "web", host: "100.64.0.1", policy: "remote-reachable", bootstrap: ["one-time-token"] },
    // A name resolves through DNS, so it may reach beyond this machine.
    {
      mode: "web",
      host: "studio.local",
      policy: "remote-reachable",
      bootstrap: ["one-time-token"],
    },
    {
      mode: "desktop",
      host: "127.0.0.1",
      policy: "desktop-managed-local",
      bootstrap: ["desktop-bootstrap"],
    },
    {
      mode: "desktop",
      host: "::",
      policy: "remote-reachable",
      bootstrap: ["desktop-bootstrap", "one-time-token"],
    },
  ] as const)("a $mode server on '$host' runs under $policy", ({ mode, host, policy, bootstrap }) =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
      assert.deepStrictEqual(yield* auth.getDescriptor, {
        policy,
        bootstrapMethods: bootstrap,
        sessionMethods: ["browser-session-cookie", "bearer-access-token"],
      });
    }).pipe(
      Effect.provide(
        EnvironmentAuthPolicy.layer.pipe(Layer.provide(ServerConfig.layerTest({ mode, host }))),
      ),
    ),
  );
});
