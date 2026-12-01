// @effect-diagnostics nodeBuiltinImport:off - the launch settings arrive on a file descriptor.
import { assert, describe, it } from "@effect/vitest";
import { ServerReady } from "@toolspell/contracts/desktopBootstrap";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { announceReady, launchSettings, readDesktopBootstrap } from "./bootstrap.ts";

const decodeReady = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerReady));

const tempFile = () =>
  NodePath.join(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-fd-")), "pipe");

const openWith = (contents: string) => {
  const file = tempFile();
  NodeFS.writeFileSync(file, contents);
  return NodeFS.openSync(file, "r");
};

const bootstrap = {
  mode: "desktop" as const,
  port: 3884,
  host: "127.0.0.1",
  home: "/data/toolspell",
  bootstrapToken: "one-time-token",
  readyFd: 4,
  exitWithStdin: true,
};

const validLineOfLength = (length: number) => {
  const padding = length - JSON.stringify({ ...bootstrap, home: "" }).length;
  return JSON.stringify({ ...bootstrap, home: "x".repeat(padding) });
};

describe("launchSettings", () => {
  // As a checkout's `.env` or an inherited env would set them.
  const flags = {
    homeDir: Option.some("/elsewhere"),
    host: "0.0.0.0",
    port: 5000,
    webOrigin: Option.some("http://localhost:5733"),
  };

  it("takes everything from the launcher's message, the web origin too", () => {
    assert.deepStrictEqual(launchSettings(Option.some(bootstrap), flags), {
      mode: "desktop",
      homeDir: Option.some("/data/toolspell"),
      host: "127.0.0.1",
      port: 3884,
      webOrigin: Option.none(),
    });
    const devDesktop = { ...bootstrap, webOrigin: "http://127.0.0.1:28100" };
    assert.deepStrictEqual(
      launchSettings(Option.some(devDesktop), flags).webOrigin,
      Option.some("http://127.0.0.1:28100"),
    );
  });

  it("takes the flags without a launcher", () => {
    assert.deepStrictEqual(launchSettings(Option.none(), flags), { mode: "web", ...flags });
  });
});

describe("readDesktopBootstrap", () => {
  it.effect("decodes the first line and ignores what follows it", () =>
    Effect.gen(function* () {
      const sent = { ...bootstrap, bootstrapSecret: "a".repeat(64) };
      const fd = openWith(`${JSON.stringify(sent)}\nlater`);
      assert.deepStrictEqual(yield* readDesktopBootstrap(fd), sent);
    }),
  );

  it.effect.each([
    { name: "not JSON", contents: "token\n", tag: "BootstrapDecodeError" },
    {
      name: "a port out of range",
      contents: `${JSON.stringify({ ...bootstrap, port: 0 })}\n`,
      tag: "BootstrapDecodeError",
    },
    {
      name: "a ready fd on stdio",
      contents: `${JSON.stringify({ ...bootstrap, readyFd: 1 })}\n`,
      tag: "BootstrapDecodeError",
    },
    {
      name: "no token",
      contents: `${JSON.stringify({ ...bootstrap, bootstrapToken: undefined })}\n`,
      tag: "BootstrapDecodeError",
    },
    {
      // Too short to be the 32 random bytes the desktop app sends; tokens from it would be guessable.
      name: "a short secret",
      contents: `${JSON.stringify({ ...bootstrap, bootstrapSecret: "a".repeat(63) })}\n`,
      tag: "BootstrapDecodeError",
    },
    {
      // One past the limit, so the newline arrives in the read after a full 64 KiB one.
      name: "a line over 64 KiB",
      contents: `${validLineOfLength(64 * 1024 + 1)}\n`,
      tag: "BootstrapReadError",
    },
  ])("fails on $name", ({ contents, tag }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readDesktopBootstrap(openWith(contents)));
      assert.strictEqual(error._tag, tag);
    }),
  );

  it.effect("fails on an fd that is not open", () =>
    Effect.gen(function* () {
      const fd = openWith("");
      NodeFS.closeSync(fd);
      const error = yield* Effect.flip(readDesktopBootstrap(fd));
      assert.strictEqual(error._tag, "BootstrapReadError");
    }),
  );
});

describe("announceReady", () => {
  it.effect("writes the origin as one ServerReady line and closes the fd", () =>
    Effect.gen(function* () {
      const file = tempFile();
      const fd = NodeFS.openSync(file, "w");
      yield* announceReady(Option.some(fd))("http://127.0.0.1:3884");
      const [line = "", ...rest] = NodeFS.readFileSync(file, "utf8").split("\n");
      assert.deepStrictEqual(yield* decodeReady(line), { origin: "http://127.0.0.1:3884" });
      assert.deepStrictEqual(rest, [""]);
      assert.throws(() => NodeFS.fstatSync(fd));
    }),
  );
});
