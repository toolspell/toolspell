// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopEnvironment.test.ts.
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const defaultInput = {
  appVersion: "1.2.3",
  appPath: "/repo/apps/desktop",
  appDataPath: "/Users/alice/Library/Application Support",
  isPackaged: false,
  resourcesPath: "/Applications/Toolspell.app/Contents/Resources",
  electronVersion: "45.4.1",
  dirname: "/repo/apps/desktop/dist-electron",
  stdinIsTerminal: true,
} satisfies DesktopEnvironment.DesktopEnvironmentInput;

const devRunnerEnv = {
  TOOLSPELL_HOME: "/repo/.toolspell",
  TOOLSPELL_PORT: "4000",
  TOOLSPELL_WEB_URL: "http://127.0.0.1:5733/",
  TOOLSPELL_DEV_WEB_SECRET: "shared",
  TOOLSPELL_DESKTOP_EXIT_WITH_STDIN: "1",
};

const resolve = (
  overrides: Partial<DesktopEnvironment.DesktopEnvironmentInput>,
  env: Record<string, string> = devRunnerEnv,
  args: ReadonlyArray<string> = ["electron", "."],
  homedir: () => string = () => "/Users/alice",
) =>
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const remaining = yield* HostProcess.Environment;
    return { environment, remaining };
  }).pipe(
    Effect.provide(
      DesktopEnvironment.layer({ ...defaultInput, ...overrides }).pipe(
        Layer.provideMerge(Layer.mergeAll(DesktopConfig.layerTest(env), NodePath.layerPosix)),
      ),
    ),
    Effect.provideService(HostProcess.Arguments, args),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.HomeDirectory, homedir),
  );

describe("DesktopEnvironment", () => {
  it.effect("keeps a development profile in the checkout's dev home", () =>
    Effect.gen(function* () {
      const { environment, remaining } = yield* resolve({});
      assert.strictEqual(environment.appName, "Toolspell Dev");
      assert.strictEqual(environment.userDataPath, "/repo/.toolspell/desktop");
      assert.deepStrictEqual(environment.logDir, Option.some("/repo/.toolspell/desktop/logs"));
      assert.strictEqual(environment.serverEntryPath, "/repo/apps/server/src/bin.ts");
      assert.strictEqual(environment.serverHome, "/repo/.toolspell");
      assert.strictEqual(environment.preloadPath, "/repo/apps/desktop/dist-electron/preload.cjs");
      assert.deepStrictEqual(
        Option.map(environment.devIcons, (icons) => icons.dock),
        Option.some("/repo/assets/dev/macos-1024.png"),
      );
      assert.deepStrictEqual(environment.configuredPort, Option.some(4000));
      assert.deepStrictEqual(environment.devWebOrigin, Option.some("http://127.0.0.1:5733"));
      assert.deepStrictEqual(
        Option.map(environment.devWebSecret, Redacted.value),
        Option.some("shared"),
      );
      assert.isTrue(environment.exitWithStdin);
      // The server it starts must not inherit what the launcher meant for this process.
      assert.deepStrictEqual(Object.keys(remaining).toSorted(), [
        "TOOLSPELL_HOME",
        "TOOLSPELL_PORT",
        "TOOLSPELL_WEB_URL",
      ]);
    }),
  );

  it.effect("ignores the dev home and Vite in a packaged app", () =>
    Effect.gen(function* () {
      const { environment } = yield* resolve({ isPackaged: true });
      assert.strictEqual(environment.appName, "Toolspell");
      assert.strictEqual(
        environment.userDataPath,
        "/Users/alice/Library/Application Support/Toolspell",
      );
      assert.isTrue(Option.isNone(environment.logDir));
      assert.isTrue(Option.isNone(environment.devWebOrigin));
      assert.isTrue(Option.isNone(environment.devIcons));
      assert.strictEqual(
        environment.serverEntryPath,
        "/Applications/Toolspell.app/Contents/Resources/server/bin.mjs",
      );
      assert.strictEqual(environment.serverHome, "/repo/.toolspell");
      const { environment: installed } = yield* resolve({ isPackaged: true }, {});
      assert.strictEqual(installed.serverHome, "/Users/alice/.toolspell");
    }),
  );

  it.effect("never asks the OS for the account's home when the home is set", () =>
    Effect.gen(function* () {
      const { environment } = yield* resolve({ isPackaged: true }, devRunnerEnv, undefined, () => {
        throw new Error("no HOME and no passwd entry");
      });
      assert.strictEqual(environment.serverHome, "/repo/.toolspell");
    }),
  );

  it.effect("runs a development server without a configured home in the checkout's", () =>
    Effect.gen(function* () {
      const { environment } = yield* resolve({}, {});
      assert.strictEqual(environment.serverHome, "/repo/.toolspell");
    }),
  );

  it.effect.each([
    { name: "a terminal launch", input: {}, args: [], mode: "foreground" },
    {
      name: "a launch without a terminal",
      input: { stdinIsTerminal: false },
      args: [],
      mode: "background",
    },
    {
      name: "a packaged app opened by the OS",
      input: { stdinIsTerminal: false, isPackaged: true },
      args: [],
      mode: "foreground",
    },
    { name: "the flag", input: {}, args: ["--background"], mode: "background" },
  ] as const)("resolves the launch mode for $name", ({ input, args, mode }) =>
    Effect.gen(function* () {
      const { environment } = yield* resolve(input, {}, ["electron", ".", ...args]);
      assert.strictEqual(environment.launchMode, mode);
      assert.strictEqual(environment.background, mode === "background");
    }),
  );
});
