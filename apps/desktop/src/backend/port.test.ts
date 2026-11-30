import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Net from "@toolspell/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { choosePort, readRememberedPort, rememberPort } from "./port.ts";

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-port-" });
  return path.join(directory, "port.json");
});

it.layer(NodeServices.layer)("remembered port", (it) => {
  it.effect("survives a round trip and replaces the previous value", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = yield* tempFile;
      assert.isTrue(Option.isNone(yield* readRememberedPort(file)));
      yield* rememberPort(file, 3884);
      yield* rememberPort(file, 3890);
      assert.deepStrictEqual(yield* readRememberedPort(file), Option.some(3890));
      assert.deepStrictEqual(yield* fs.readDirectory(path.dirname(file)), ["port.json"]);
    }),
  );

  it.effect.each(["", "{", '{"port":"3884"}', '{"port":0}', '{"port":70000}', '{"port":3884.5}'])(
    "ignores %j",
    (content) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* tempFile;
        yield* fs.writeFileString(file, content);
        assert.isTrue(Option.isNone(yield* readRememberedPort(file)));
      }),
  );
});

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
    {
      name: "reuses the remembered port while it is free",
      remembered: 41_234,
      busy: [],
      port: 41_234,
    },
    {
      name: "scans when the remembered one is taken",
      remembered: 3884,
      busy: [3884, 3885],
      port: 3886,
    },
    {
      name: "skips a port another process holds on any interface",
      remembered: 41_234,
      busy: ["41234@::", "3884@0.0.0.0", "3885@127.0.0.1"],
      port: 3886,
    },
    { name: "scans from the first port without one", remembered: undefined, busy: [], port: 3884 },
    {
      name: "lets the OS pick when every scanned port is taken",
      remembered: undefined,
      busy: "scanned" as const,
      port: 50_123,
    },
  ])("$name", ({ remembered, busy, port }) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* choosePort(Option.fromUndefinedOr(remembered)), port);
    }).pipe(net(busy)),
  );

  it.effect("asks the OS again when its port is taken on another interface", () =>
    Effect.gen(function* () {
      const busy = [...Array.from({ length: 100 }, (_, index) => 3884 + index), "50123@::"];
      assert.strictEqual(
        yield* choosePort(Option.none()).pipe(net(busy, [50_123, 50_124])),
        50_124,
      );
      const error = yield* Effect.flip(choosePort(Option.none()).pipe(net(busy, [50_123])));
      assert.strictEqual(error._tag, "DesktopPortUnavailableError");
    }),
  );
});
