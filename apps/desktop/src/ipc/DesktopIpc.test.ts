// Adapted from T3 Code (MIT): apps/desktop/src/ipc/DesktopIpc.test.ts.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronIpcMain from "../electron/ElectronIpcMain.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

const APP_ORIGIN = "toolspell-dev://app";
const isChannelTakenError = Schema.is(DesktopIpc.DesktopIpcChannelTakenError);

const makeListeners = (): ElectronIpcMain.IpcMainListeners => ({
  invoke: new Map(),
  sync: new Map(),
});

/** Settles a listener's answer, so a rejection becomes its message. */
const settle = (answer: unknown) =>
  Effect.promise(() =>
    Promise.resolve(answer).then(
      (value) => ({ value }),
      (error: Error) => ({ error: error.message }),
    ),
  );

const appEvent = { sender: { id: 1 }, senderFrame: null };

/** Calls a sync listener as Electron would; a throw would be an uncaught main-process error. */
const sendSync = (listeners: ElectronIpcMain.IpcMainListeners, channel: string) => {
  const event = { ...appEvent, returnValue: "unset" as unknown };
  listeners.sync.get(channel)!(event);
  return event.returnValue;
};

class InvalidCountError extends Schema.TaggedError<InvalidCountError>()("InvalidCountError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The count must be a whole number.";
  }
}

const tokenMethod = DesktopIpc.makeIpcMethod({
  channel: "token",
  payload: Schema.Void,
  invalidPayload: (cause) => cause,
  result: Schema.String,
  handler: () => Effect.succeed("secret"),
});

/** The real trust check, with the main window showing `mainFrame` once there is one. */
const layerApp = (
  ipcMain: Layer.Layer<ElectronIpcMain.ElectronIpcMain>,
  mainFrame: { readonly url: string } | undefined,
) =>
  DesktopIpc.layer.pipe(
    Layer.provide(ipcMain),
    Layer.provide(
      Layer.mock(ElectronWindow.ElectronWindow, {
        main: Effect.succeed(
          Option.fromNullishOr(mainFrame).pipe(
            Option.map(
              (frame) =>
                ({ webContents: { id: 1, mainFrame: frame } }) as unknown as Electron.BrowserWindow,
            ),
          ),
        ),
      }),
    ),
    Layer.provide(
      DesktopEnvironment.layerTest({ isDevelopment: true }).pipe(Layer.provide(NodeServices.layer)),
    ),
  );

describe("DesktopIpc trust", () => {
  const appFrame = { url: `${APP_ORIGIN}/workspaces` };
  const localPage = { url: "data:text/html,Starting" };
  const backendOrigin = { url: "http://127.0.0.1:3884/" };
  const packagedOrigin = { url: "toolspell://app/" };
  const otherHost = { url: "toolspell-dev://other/" };

  it.effect.each([
    { name: "the app in the main window's top frame", mainFrame: appFrame, trusted: true },
    { name: "a subframe", senderFrame: { ...appFrame }, mainFrame: appFrame, trusted: false },
    { name: "another window", senderId: 2, mainFrame: appFrame, trusted: false },
    { name: "a destroyed frame", senderFrame: null, mainFrame: appFrame, trusted: false },
    { name: "a local page", mainFrame: localPage, trusted: false },
    { name: "the server's own origin", mainFrame: backendOrigin, trusted: false },
    { name: "the packaged app's origin in development", mainFrame: packagedOrigin, trusted: false },
    { name: "another host on the app's scheme", mainFrame: otherHost, trusted: false },
    {
      name: "any frame before the window exists",
      senderFrame: appFrame,
      mainFrame: undefined,
      trusted: false,
    },
  ])(
    "answers $name: $trusted",
    ({ mainFrame, senderId = 1, senderFrame = mainFrame ?? null, trusted }) =>
      Effect.gen(function* () {
        const listeners = makeListeners();
        const ipc = yield* DesktopIpc.DesktopIpc.pipe(
          Effect.provide(layerApp(ElectronIpcMain.layerTest(listeners), mainFrame)),
        );
        yield* ipc.handle(tokenMethod);
        yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

        const event = { sender: { id: senderId }, senderFrame, returnValue: "unset" as unknown };
        const answer = yield* settle(listeners.invoke.get("token")!(event, undefined));
        listeners.sync.get("token-sync")!(event);

        if (trusted) {
          assert.deepStrictEqual(answer, { value: "secret" });
          assert.strictEqual(event.returnValue, "secret");
        } else {
          assert.deepStrictEqual(answer, {
            error: "Only the Toolspell window may use the desktop bridge.",
          });
          assert.isUndefined(event.returnValue);
        }
      }),
  );
});

describe("DesktopIpc registration", () => {
  it.effect("registers for the scope, then removes the handlers", () =>
    Effect.gen(function* () {
      const listeners = makeListeners();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const ipc = yield* DesktopIpc.DesktopIpc;
          yield* ipc.handle(tokenMethod);
          yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });
          assert.deepStrictEqual(
            [...listeners.invoke.keys(), ...listeners.sync.keys()],
            ["token", "token-sync"],
          );
        }).pipe(Effect.provide(DesktopIpc.layerTest(listeners))),
      );
      assert.deepStrictEqual([...listeners.invoke.keys(), ...listeners.sync.keys()], []);
    }),
  );

  it.effect("refuses a second handler for a channel and keeps the first until its scope ends", () =>
    Effect.gen(function* () {
      const listeners = makeListeners();
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(DesktopIpc.layerTest(listeners)),
      );
      const first = yield* Scope.make();
      yield* ipc.handle(tokenMethod).pipe(Scope.provide(first));
      const live = listeners.invoke.get("token");

      const second = yield* Scope.make();
      const duplicate = yield* Effect.flip(ipc.handle(tokenMethod).pipe(Scope.provide(second)));
      assert.isTrue(isChannelTakenError(duplicate));
      yield* Scope.close(second, Exit.void);
      assert.strictEqual(listeners.invoke.get("token"), live);

      yield* Scope.close(first, Exit.void);
      assert.isFalse(listeners.invoke.has("token"));
      yield* ipc.handle(tokenMethod);
      assert.isTrue(listeners.invoke.has("token"));
    }),
  );
  it.effect("a channel Electron refuses fails registration and keeps Electron's handler", () =>
    Effect.gen(function* () {
      const removed: Array<string> = [];
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(
          layerApp(
            Layer.mock(ElectronIpcMain.ElectronIpcMain, {
              handle: (channel) =>
                Effect.fail(
                  new ElectronIpcMain.ElectronIpcMainRegisterError({
                    handlerKind: "invoke",
                    channel,
                    cause: new Error("Attempted to register a second handler"),
                  }),
                ),
              removeHandler: (channel) => Effect.sync(() => void removed.push(channel)),
            }),
            undefined,
          ),
        ),
      );
      const scope = yield* Scope.make();
      const error = yield* Effect.flip(ipc.handle(tokenMethod).pipe(Scope.provide(scope)));
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(error._tag, "ElectronIpcMainRegisterError");
      assert.deepStrictEqual(removed, []);
    }),
  );
});

describe("DesktopIpc calls", () => {
  it.effect("answers a payload its schema refuses with the method's message, not the value", () =>
    Effect.gen(function* () {
      const listeners = makeListeners();
      const received: Array<number> = [];
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(DesktopIpc.layerTest(listeners)),
      );
      yield* ipc.handle(
        DesktopIpc.makeIpcMethod({
          channel: "count",
          payload: Schema.Int,
          invalidPayload: (cause) => new InvalidCountError({ cause }),
          result: Schema.Void,
          handler: (count) => Effect.sync(() => void received.push(count)),
        }),
      );
      const answer = yield* settle(listeners.invoke.get("count")!(appEvent, "secret-value"));
      assert.deepStrictEqual(answer, { error: "The count must be a whole number." });
      assert.deepStrictEqual(received, []);
    }),
  );

  it.effect("answers with the encoded result", () =>
    Effect.gen(function* () {
      const listeners = makeListeners();
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(DesktopIpc.layerTest(listeners)),
      );
      const home = new URL("https://example.com/home");
      yield* ipc.handle(
        DesktopIpc.makeIpcMethod({
          channel: "home",
          payload: Schema.Void,
          invalidPayload: (cause) => cause,
          result: Schema.URLFromString,
          handler: () => Effect.succeed(home),
        }),
      );
      yield* ipc.handleSync(
        DesktopIpc.makeSyncIpcMethod({
          channel: "home-sync",
          result: Schema.URLFromString,
          handler: () => Effect.succeed(home),
        }),
      );
      assert.deepStrictEqual(yield* settle(listeners.invoke.get("home")!(appEvent, undefined)), {
        value: "https://example.com/home",
      });
      assert.strictEqual(sendSync(listeners, "home-sync"), "https://example.com/home");
    }),
  );

  it.effect.each([
    { name: "fails", handler: () => Effect.fail("refused") },
    { name: "dies", handler: () => Effect.die("broken") },
    {
      name: "does not finish synchronously",
      handler: () => Effect.promise(() => Promise.resolve(1)),
    },
  ])("a sync handler that $name answers undefined without throwing", ({ handler }) =>
    Effect.gen(function* () {
      const listeners = makeListeners();
      const logs: Array<{ annotations: Record<string, unknown>; hasCause: boolean }> = [];
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(DesktopIpc.layerTest(listeners)),
      );
      yield* ipc.handleSync({ channel: "sync", handler }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ cause, fiber }) => {
              logs.push({
                annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
                hasCause: cause.reasons.length > 0,
              });
            }),
          ]),
        ),
      );
      assert.isUndefined(sendSync(listeners, "sync"));
      // The failure travels as the log's cause; annotations stay bounded.
      assert.deepStrictEqual(logs, [
        { annotations: { component: "desktop-ipc", channel: "sync" }, hasCause: true },
      ]);
    }),
  );
});
