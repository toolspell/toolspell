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
  const net = (busy: ReadonlyArray<number> | "all") =>
    Effect.provideService(Net.NetService, {
      canListenOnHost: (port) => Effect.succeed(busy !== "all" && !busy.includes(port)),
      probeListenOnHost: () => Effect.die("unused"),
      reserveLoopbackPort: () => Effect.succeed(50_123),
    });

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
    { name: "scans from the first port without one", remembered: undefined, busy: [], port: 3884 },
    {
      name: "lets the OS pick when every scanned port is taken",
      remembered: undefined,
      busy: "all" as const,
      port: 50_123,
    },
  ])("$name", ({ remembered, busy, port }) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* choosePort(Option.fromUndefinedOr(remembered)), port);
    }).pipe(net(busy)),
  );
});
