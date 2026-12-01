import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

/** The parts of an Electron IPC event the app reads. */
export interface IpcInvokeEvent {
  readonly sender: { readonly id: number };
  /** Null once the frame is gone. */
  readonly senderFrame: { readonly url: string } | null;
}

export interface IpcSyncEvent extends IpcInvokeEvent {
  returnValue: unknown;
}

export type IpcHandleListener = (event: IpcInvokeEvent, raw: unknown) => unknown;
export type IpcSyncListener = (event: IpcSyncEvent) => void;

/** Electron refuses a second handler for a channel, among other things. */
export class ElectronIpcMainRegisterError extends Schema.TaggedError<ElectronIpcMainRegisterError>()(
  "ElectronIpcMainRegisterError",
  {
    handlerKind: Schema.Literals(["invoke", "sync"]),
    channel: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to register the ${this.handlerKind} IPC handler for ${this.channel}.`;
  }
}

export class ElectronIpcMain extends Context.Service<
  ElectronIpcMain,
  {
    readonly handle: (
      channel: string,
      listener: IpcHandleListener,
    ) => Effect.Effect<void, ElectronIpcMainRegisterError>;
    readonly removeHandler: (channel: string) => Effect.Effect<void>;
    readonly on: (
      channel: string,
      listener: IpcSyncListener,
    ) => Effect.Effect<void, ElectronIpcMainRegisterError>;
    readonly removeListener: (channel: string, listener: IpcSyncListener) => Effect.Effect<void>;
  }
>()("@toolspell/desktop/electron/ElectronIpcMain") {}

const make = ElectronIpcMain.of({
  handle: Effect.fn("ElectronIpcMain.handle")(function (channel, listener) {
    return Effect.try({
      try: () => Electron.ipcMain.handle(channel, listener),
      catch: (cause) => new ElectronIpcMainRegisterError({ handlerKind: "invoke", channel, cause }),
    });
  }),
  removeHandler: Effect.fn("ElectronIpcMain.removeHandler")(function (channel) {
    return Effect.sync(() => Electron.ipcMain.removeHandler(channel));
  }),
  on: Effect.fn("ElectronIpcMain.on")(function (channel, listener) {
    return Effect.try({
      try: () => void Electron.ipcMain.on(channel, listener),
      catch: (cause) => new ElectronIpcMainRegisterError({ handlerKind: "sync", channel, cause }),
    });
  }),
  removeListener: Effect.fn("ElectronIpcMain.removeListener")(function (channel, listener) {
    return Effect.sync(() => void Electron.ipcMain.removeListener(channel, listener));
  }),
});

export const layer = Layer.succeed(ElectronIpcMain, make);

/** Listeners a test double keeps, so a test can call them as Electron would. */
export interface IpcMainListeners {
  readonly invoke: Map<string, IpcHandleListener>;
  readonly sync: Map<string, IpcSyncListener>;
}

export const layerTest = (listeners: IpcMainListeners) =>
  Layer.succeed(
    ElectronIpcMain,
    ElectronIpcMain.of({
      handle: Effect.fn("ElectronIpcMain.handle")(function* (channel, listener) {
        listeners.invoke.set(channel, listener);
      }),
      removeHandler: Effect.fn("ElectronIpcMain.removeHandler")(function* (channel) {
        listeners.invoke.delete(channel);
      }),
      on: Effect.fn("ElectronIpcMain.on")(function* (channel, listener) {
        listeners.sync.set(channel, listener);
      }),
      removeListener: Effect.fn("ElectronIpcMain.removeListener")(function* (channel, listener) {
        if (listeners.sync.get(channel) === listener) listeners.sync.delete(channel);
      }),
    }),
  );
