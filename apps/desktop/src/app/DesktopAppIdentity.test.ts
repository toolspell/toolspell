import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import { vi } from "vite-plus/test";

const { registerSchemesAsPrivileged } = vi.hoisted(() => ({
  registerSchemesAsPrivileged: vi.fn(),
}));

vi.mock("electron", () => ({ protocol: { registerSchemesAsPrivileged } }));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

const recordingElectronApp = (calls: Array<string>, options: { readonly locked: boolean }) => {
  const record = (call: string) =>
    Effect.sync(() => {
      calls.push(call);
    });
  const app: Partial<ElectronApp.ElectronApp["Service"]> = {
    setActivationPolicy: (policy) => record(`activationPolicy ${policy}`),
    setName: (name) => record(`name ${name}`),
    setPath: (name, path) => record(`path ${name} ${path}`),
    requestSingleInstanceLock: Effect.as(record("singleInstanceLock"), options.locked),
    quit: record("quit"),
    setAppLogsPath: (path) => record(`logsPath ${path}`),
    setAboutPanelOptions: () => record("aboutPanel"),
    getPath: (name) => Effect.succeed(`/electron/${name}`),
  };
  return Layer.succeed(ElectronApp.ElectronApp, app as ElectronApp.ElectronApp["Service"]);
};

const preReady = (
  calls: Array<string>,
  options: { readonly locked: boolean; readonly background: boolean },
) => {
  registerSchemesAsPrivileged.mockReset();
  registerSchemesAsPrivileged.mockImplementation(
    (schemes: ReadonlyArray<{ readonly scheme: string }>) =>
      calls.push(`privileged ${schemes.map(({ scheme }) => scheme).join(" ")}`),
  );
  return DesktopAppIdentity.layer.pipe(
    Layer.provideMerge(DesktopPreReadyPlatform.layer),
    Layer.provide(recordingElectronApp(calls, options)),
    Layer.provide(
      DesktopEnvironment.layerTest({
        background: options.background,
        userDataPath: "/repo/.toolspell/desktop",
        logDir: Option.some("/repo/.toolspell/desktop/logs"),
      }).pipe(Layer.provide(NodePath.layerPosix)),
    ),
  );
};

describe("pre-ready startup", () => {
  it.effect("sets the identity, takes the lock, then names the logs, before anything else", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const identity = yield* DesktopAppIdentity.DesktopAppIdentity.pipe(
        Effect.provide(preReady(calls, { locked: true, background: true })),
      );
      assert.strictEqual(identity.logDir, "/electron/logs");
      assert.deepStrictEqual(calls, [
        "privileged toolspell toolspell-dev",
        "activationPolicy prohibited",
        "name Toolspell Dev",
        "path userData /repo/.toolspell/desktop",
        "singleInstanceLock",
        "logsPath /repo/.toolspell/desktop/logs",
        "aboutPanel",
      ]);
      // T3 Code's privileges; only the packaged scheme caches compiled code.
      assert.deepStrictEqual(registerSchemesAsPrivileged.mock.calls[0]?.[0], [
        {
          scheme: "toolspell",
          privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true,
            codeCache: true,
          },
        },
        {
          scheme: "toolspell-dev",
          privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true,
          },
        },
      ]);
    }),
  );

  it.effect("quits a second instance with exit code 0 before building the rest", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const exit = yield* Effect.exit(
        DesktopAppIdentity.DesktopAppIdentity.pipe(
          Effect.provide(preReady(calls, { locked: false, background: false })),
        ),
      );
      assert.deepStrictEqual(calls, [
        "privileged toolspell toolspell-dev",
        "name Toolspell Dev",
        "path userData /repo/.toolspell/desktop",
        "singleInstanceLock",
        "quit",
      ]);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      let code: number | undefined;
      Runtime.defaultTeardown(exit, (exitCode) => {
        code = exitCode;
      });
      assert.strictEqual(code, 0);
    }),
  );
});
