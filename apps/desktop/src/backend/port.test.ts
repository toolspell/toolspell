import { assert, describe, it } from "@effect/vitest";
import * as Net from "@toolspell/shared/Net";
import * as Effect from "effect/Effect";

import { choosePort } from "./port.ts";

describe("choosePort", () => {
  const SCANNED = (port: number) => port >= 3884 && port < 3984;
  /**
   * Ports taken on every host, or as `port@host` on that one alone; "scanned" takes every port
   * the scan tries. The OS hands out `osPorts` in turn.
   */
  const net = (
    busy: ReadonlyArray<number | string> | "scanned",
    osPorts: ReadonlyArray<number> = [50_123],
  ) => {
    let next = 0;
    return Effect.provideService(Net.NetService, {
      canListenOnHost: (port, host) =>
        Effect.succeed(
          busy === "scanned"
            ? !SCANNED(port)
            : !busy.includes(port) && !busy.includes(`${port}@${host}`),
        ),
      probeListenOnHost: () => Effect.die("unused"),
      reserveLoopbackPort: () => Effect.sync(() => osPorts[next++ % osPorts.length] ?? 0),
    });
  };

  it.effect.each([
    { name: "scans from the first port", busy: [], port: 3884 },
    { name: "skips ports another process holds", busy: [3884, 3885], port: 3886 },
    {
      name: "skips a port another process holds on any interface",
      busy: ["3884@::", "3885@0.0.0.0", "3886@127.0.0.1"],
      port: 3887,
    },
    {
      name: "lets the OS pick when every scanned port is taken",
      busy: "scanned" as const,
      port: 50_123,
    },
  ])("$name", ({ busy, port }) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* choosePort, port);
    }).pipe(net(busy)),
  );

  it.effect("asks the OS again when its port is taken on another interface", () =>
    Effect.gen(function* () {
      const busy = [...Array.from({ length: 100 }, (_, index) => 3884 + index), "50123@::"];
      assert.strictEqual(yield* choosePort.pipe(net(busy, [50_123, 50_124])), 50_124);
      const error = yield* Effect.flip(choosePort.pipe(net(busy, [50_123])));
      assert.strictEqual(error._tag, "DesktopPortUnavailableError");
    }),
  );
});
