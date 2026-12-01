import { assert, it } from "@effect/vitest";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { reportBeforeLog } from "./DesktopStartupFailure.ts";

const unused = <S>(_tag: { readonly Service: S }) => ({}) as S;

const badPort = Cause.fail(new Error("TOOLSPELL_PORT must be a port."));

it.effect.each([
  {
    name: "a person's launch shows the error box",
    cause: badPort,
    argv: ["electron", "."],
    stdinIsTerminal: true,
    shown: true,
  },
  {
    name: "a background launch leaves it to stderr",
    cause: badPort,
    argv: ["electron", ".", "--background"],
    stdinIsTerminal: true,
    shown: false,
  },
  {
    name: "a launch without a terminal is in the background",
    cause: badPort,
    argv: ["electron", "."],
    stdinIsTerminal: false,
    shown: false,
  },
  {
    name: "yielding to the running instance is no failure",
    cause: Cause.interrupt(),
    argv: ["electron", "."],
    stdinIsTerminal: true,
    shown: false,
  },
])("a failure before the log exists: $name", ({ cause, argv, stdinIsTerminal, shown }) =>
  Effect.gen(function* () {
    const boxes: Array<string> = [];
    yield* reportBeforeLog(cause, stdinIsTerminal).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ElectronApp.ElectronApp, {
            ...unused(ElectronApp.ElectronApp),
            metadata: Effect.succeed({
              appVersion: "0.0.0",
              appPath: "/toolspell/apps/desktop",
              appDataPath: "/appData",
              isPackaged: false,
              resourcesPath: "/resources",
              electronVersion: "0.0.0",
            }),
          }),
          Layer.succeed(ElectronDialog.ElectronDialog, {
            ...unused(ElectronDialog.ElectronDialog),
            showErrorBox: (title, content) => Effect.sync(() => boxes.push(`${title}: ${content}`)),
          }),
        ),
      ),
      Effect.provideService(HostProcess.Arguments, argv),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepStrictEqual(
      boxes,
      shown ? ["Toolspell could not start: TOOLSPELL_PORT must be a port."] : [],
    );
  }),
);
