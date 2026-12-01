import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import type * as ElectronIpcMain from "../../electron/ElectronIpcMain.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { installDesktopIpcHandlers } from "../DesktopIpcHandlers.ts";

const BACKEND = { httpBaseUrl: "http://127.0.0.1:3884/", wsBaseUrl: "ws://127.0.0.1:3884/" };

/** The installed handlers on doubles, invoked as the app window would. */
const installed = Effect.gen(function* () {
  const listeners: ElectronIpcMain.IpcMainListeners = { invoke: new Map(), sync: new Map() };
  const calls: Array<string> = [];
  const state = Context.get(yield* Layer.build(DesktopState.layer), DesktopState.DesktopState);
  yield* installDesktopIpcHandlers().pipe(
    Effect.provide(
      Layer.mergeAll(
        DesktopIpc.layerTest(listeners),
        Layer.succeed(DesktopState.DesktopState, state),
        Layer.mock(DesktopWindow.DesktopWindow, {
          openExternal: (url) => Effect.sync(() => void calls.push(`open ${url}`)),
          setTheme: (source) => Effect.sync(() => void calls.push(`theme ${source}`)),
        }),
        Layer.mock(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
          getBearerToken: (refused) =>
            Effect.sync(() => {
              calls.push(`token after ${Option.getOrElse(refused, () => "nothing")}`);
              return Redacted.make("bearer-2");
            }),
        }),
      ),
    ),
  );
  const call = (channel: string, raw: unknown) =>
    Effect.promise(() =>
      Promise.resolve(
        listeners.invoke.get(channel)!({ sender: { id: 1 }, senderFrame: null }, raw),
      ).then(
        (value: unknown) => (value === undefined ? "done" : value),
        (error: Error) => error.message,
      ),
    );
  const callSync = (channel: string) => {
    const event = { sender: { id: 1 }, senderFrame: null, returnValue: "unset" as unknown };
    listeners.sync.get(channel)!(event);
    return event.returnValue;
  };
  return { call, callSync, calls, state };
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
    {
      channel: IpcChannels.GET_BEARER_TOKEN_CHANNEL,
      raw: undefined,
      answer: "bearer-2",
      calls: ["token after nothing"],
    },
    {
      channel: IpcChannels.GET_BEARER_TOKEN_CHANNEL,
      raw: "bearer-1",
      answer: "bearer-2",
      calls: ["token after bearer-1"],
    },
    {
      channel: IpcChannels.GET_BEARER_TOKEN_CHANNEL,
      raw: 42,
      answer: "The refused token must be a token string.",
      calls: [],
    },
  ])("$channel with $raw", ({ channel, raw, answer, calls }) =>
    Effect.gen(function* () {
      const app = yield* installed;
      assert.strictEqual(yield* app.call(channel, raw), answer);
      assert.deepStrictEqual(app.calls, calls);
    }),
  );

  it.effect("the database upgrade's step is there while it runs, and null otherwise", () =>
    Effect.gen(function* () {
      const app = yield* installed;
      const channel = IpcChannels.GET_DATABASE_MIGRATION_PROGRESS_CHANNEL;
      assert.isNull(yield* app.call(channel, undefined));
      yield* SubscriptionRef.set(app.state.databaseMigrationProgress, { current: 2, total: 5 });
      assert.deepStrictEqual(yield* app.call(channel, undefined), { current: 2, total: 5 });
      assert.strictEqual(yield* app.call(channel, "extra"), "This call takes no payload.");
    }),
  );

  it.effect("the local backend is null until a run is ready, and again once it ends", () =>
    Effect.gen(function* () {
      const app = yield* installed;
      assert.isNull(app.callSync(IpcChannels.GET_LOCAL_BACKEND_CHANNEL));
      yield* SubscriptionRef.set(app.state.readyBackend, Option.some(BACKEND));
      assert.deepStrictEqual(app.callSync(IpcChannels.GET_LOCAL_BACKEND_CHANNEL), BACKEND);
      // In development it names Vite too, where browsers open the app.
      const development = { ...BACKEND, webBaseUrl: "http://127.0.0.1:5733/" };
      yield* SubscriptionRef.set(app.state.readyBackend, Option.some(development));
      assert.deepStrictEqual(app.callSync(IpcChannels.GET_LOCAL_BACKEND_CHANNEL), development);
      yield* SubscriptionRef.set(app.state.readyBackend, Option.none());
      assert.isNull(app.callSync(IpcChannels.GET_LOCAL_BACKEND_CHANNEL));
    }),
  );
});
