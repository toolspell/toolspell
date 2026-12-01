import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import type * as ElectronIpcMain from "../../electron/ElectronIpcMain.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { installDesktopIpcHandlers } from "../DesktopIpcHandlers.ts";

/** The installed handlers on a window double, invoked as the app window would. */
const installed = Effect.gen(function* () {
  const listeners: ElectronIpcMain.IpcMainListeners = { invoke: new Map(), sync: new Map() };
  const calls: Array<string> = [];
  yield* installDesktopIpcHandlers().pipe(
    Effect.provide(
      Layer.mergeAll(
        DesktopIpc.layerTest(listeners),
        Layer.mock(DesktopWindow.DesktopWindow, {
          openExternal: (url) => Effect.sync(() => void calls.push(`open ${url}`)),
          setTheme: (source) => Effect.sync(() => void calls.push(`theme ${source}`)),
        }),
      ),
    ),
  );
  const call = (channel: string, raw: unknown) =>
    Effect.promise(() =>
      Promise.resolve(
        listeners.invoke.get(channel)!({ sender: { id: 1 }, senderFrame: null }, raw),
      ).then(
        () => "done",
        (error: Error) => error.message,
      ),
    );
  return { call, calls };
});

describe("window IPC methods", () => {
  it.effect.each([
    { channel: IpcChannels.SET_THEME_CHANNEL, raw: "dark", answer: "done", calls: ["theme dark"] },
    {
      channel: IpcChannels.SET_THEME_CHANNEL,
      raw: "sepia",
      answer: "The theme must be system, light, or dark.",
      calls: [],
    },
    {
      channel: IpcChannels.OPEN_EXTERNAL_CHANNEL,
      raw: "https://example.com/a b",
      answer: "done",
      calls: ["open https://example.com/a%20b"],
    },
    {
      channel: IpcChannels.OPEN_EXTERNAL_CHANNEL,
      raw: "file:///etc/passwd",
      answer: "Only http and https links open in the browser.",
      calls: [],
    },
  ])("$channel with $raw", ({ channel, raw, answer, calls }) =>
    Effect.gen(function* () {
      const app = yield* installed;
      assert.strictEqual(yield* app.call(channel, raw), answer);
      assert.deepStrictEqual(app.calls, calls);
    }),
  );
});
