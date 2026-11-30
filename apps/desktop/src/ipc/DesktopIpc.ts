// Adapted from T3 Code (MIT): apps/desktop/src/ipc/DesktopIpc.ts.
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronIpcMain from "../electron/ElectronIpcMain.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";

const { logWarning, logError } = makeComponentLogger("desktop-ipc");

type HandlerKind = "invoke" | "sync";

export class DesktopIpcChannelTakenError extends Schema.TaggedError<DesktopIpcChannelTakenError>()(
  "DesktopIpcChannelTakenError",
  {
    handlerKind: Schema.Literals(["invoke", "sync"]),
    channel: Schema.String,
  },
) {
  override get message(): string {
    return `The ${this.handlerKind} IPC channel ${this.channel} already has a handler.`;
  }
}

/** The renderer sees this message, so it names no sender details. */
export class DesktopIpcUntrustedSenderError extends Schema.TaggedError<DesktopIpcUntrustedSenderError>()(
  "DesktopIpcUntrustedSenderError",
  { channel: Schema.String },
) {
  override get message(): string {
    return "Only the Toolspell window may use the desktop bridge.";
  }
}

type DesktopIpcRegistrationError =
  | DesktopIpcChannelTakenError
  | ElectronIpcMain.ElectronIpcMainRegisterError;

export type DesktopIpcSenderGuard = (
  event: ElectronIpcMain.IpcInvokeEvent,
) => Effect.Effect<boolean>;

export interface DesktopIpcMethod<E, R> {
  readonly channel: string;
  readonly handler: (raw: unknown) => Effect.Effect<unknown, E, R>;
}

export interface DesktopSyncIpcMethod<E, R> {
  readonly channel: string;
  readonly handler: () => Effect.Effect<unknown, E, R>;
}

export class DesktopIpc extends Context.Service<
  DesktopIpc,
  {
    /** Answers `ipcRenderer.invoke` until the scope closes; an untrusted sender's promise rejects. */
    readonly handle: <E, R>(
      method: DesktopIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
    /**
     * Answers `ipcRenderer.sendSync` until the scope closes. An untrusted sender, a failure, or a
     * handler that does not finish synchronously gets undefined: a throw would reach no one.
     */
    readonly handleSync: <E, R>(
      method: DesktopSyncIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
  }
>()("@toolspell/desktop/ipc/DesktopIpc") {}

// ipcMain serves every frame of every window, so each call checks who sent it.
const make = Effect.fn("DesktopIpc.make")(function* (isTrustedSender: DesktopIpcSenderGuard) {
  const ipcMain = yield* ElectronIpcMain.ElectronIpcMain;
  // Each registration's token, so a release removes only the handler it installed.
  const owners = yield* Ref.make(new Map<string, symbol>());

  /** Claims the channel for this registration until the scope closes; Electron calls follow. */
  const claim = (
    handlerKind: HandlerKind,
    channel: string,
    install: Effect.Effect<void, ElectronIpcMain.ElectronIpcMainRegisterError>,
    uninstall: Effect.Effect<void>,
  ) => {
    const token = Symbol(channel);
    const unclaim = Ref.modify(owners, (current) => {
      if (current.get(channel) !== token) return [false, current] as const;
      const next = new Map(current);
      next.delete(channel);
      return [true, next] as const;
    });
    const release = Effect.flatMap(unclaim, (owned) => (owned ? uninstall : Effect.void));
    return Effect.acquireRelease(
      Effect.gen(function* () {
        const taken = yield* Ref.modify(owners, (current) =>
          current.has(channel)
            ? ([true, current] as const)
            : ([false, new Map(current).set(channel, token)] as const),
        );
        if (taken) return yield* new DesktopIpcChannelTakenError({ handlerKind, channel });
        // A failed install leaves whatever Electron already had on the channel in place.
        yield* install.pipe(Effect.onError(() => unclaim));
      }),
      () => release,
    );
  };

  return DesktopIpc.of({
    handle: Effect.fn("DesktopIpc.registerInvoke")(function* <E, R>({
      channel,
      handler,
    }: DesktopIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      // Electron calls back outside any fiber; this context keeps the run's log annotations.
      const runPromise = Effect.runPromiseWith(yield* Effect.context<R>());
      const listener: ElectronIpcMain.IpcHandleListener = (event, raw) =>
        runPromise(
          Effect.gen(function* () {
            if (!(yield* isTrustedSender(event))) {
              return yield* new DesktopIpcUntrustedSenderError({ channel });
            }
            return yield* handler(raw);
          }).pipe(
            Effect.annotateLogs({ channel }),
            Effect.withSpan("DesktopIpc.invoke", { attributes: { channel } }),
          ),
        );
      yield* claim(
        "invoke",
        channel,
        ipcMain.handle(channel, listener),
        ipcMain.removeHandler(channel),
      );
    }),

    handleSync: Effect.fn("DesktopIpc.registerSync")(function* <E, R>({
      channel,
      handler,
    }: DesktopSyncIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      const runSyncExit = Effect.runSyncExitWith(yield* Effect.context<R>());
      const listener: ElectronIpcMain.IpcSyncListener = (event) => {
        const exit = runSyncExit(
          Effect.gen(function* () {
            if (!(yield* isTrustedSender(event))) {
              yield* logWarning("Rejected sync IPC from an untrusted sender.");
              return undefined;
            }
            return yield* handler();
          }).pipe(
            Effect.annotateLogs({ channel }),
            Effect.withSpan("DesktopIpc.invokeSync", { attributes: { channel } }),
          ),
        );
        if (Exit.isFailure(exit)) {
          runSyncExit(
            logError("A sync IPC handler failed.", { channel, cause: Cause.pretty(exit.cause) }),
          );
        }
        event.returnValue = Exit.isSuccess(exit) ? exit.value : undefined;
      };
      yield* claim(
        "sync",
        channel,
        ipcMain.on(channel, listener),
        ipcMain.removeListener(channel, listener),
      );
    }),
  });
});

const originOf = (url: string) => (URL.canParse(url) ? new URL(url).origin : undefined);

/**
 * Only the main window's top frame showing the app may call. The origin check matters because
 * the window's local startup and retry pages run the preload too.
 */
export const layer = Layer.effect(
  DesktopIpc,
  Effect.gen(function* () {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const state = yield* DesktopState.DesktopState;
    return yield* make((event) =>
      Effect.gen(function* () {
        const main = yield* electronWindow.main;
        const origins = yield* Ref.get(state.origins);
        return (
          Option.isSome(main) &&
          Option.isSome(origins) &&
          main.value.webContents.id === event.sender.id &&
          event.senderFrame !== null &&
          main.value.webContents.mainFrame === event.senderFrame &&
          originOf(event.senderFrame.url) === origins.value.web
        );
      }),
    );
  }),
);

/** Trusts every sender and keeps the listeners where the test can call them. */
export const layerTest = (listeners: ElectronIpcMain.IpcMainListeners) =>
  Layer.effect(
    DesktopIpc,
    make(() => Effect.succeed(true)),
  ).pipe(Layer.provide(ElectronIpcMain.layerTest(listeners)));

export interface DesktopIpcMethodRegistration<
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  InvalidPayload,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly payload: Schema.Codec<
    Payload,
    EncodedPayload,
    PayloadDecodingServices,
    PayloadEncodingServices
  >;
  /** What the renderer learns about a payload the schema refuses; never the value itself. */
  readonly invalidPayload: (cause: Schema.SchemaError) => InvalidPayload;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: (input: Payload) => Effect.Effect<Result, E, R>;
}

/**
 * An invoke method whose payload is decoded and whose result is encoded by schema. A result that
 * does not encode is a bug in the main process, so it is a defect.
 */
export const makeIpcMethod = <
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  InvalidPayload,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopIpcMethodRegistration<
    Payload,
    EncodedPayload,
    Result,
    EncodedResult,
    E,
    R,
    InvalidPayload,
    PayloadDecodingServices,
    PayloadEncodingServices,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopIpcMethod<E | InvalidPayload, R | PayloadDecodingServices | ResultEncodingServices> => {
  const decode = Schema.decodeUnknownEffect(method.payload);
  const encode = Schema.encodeUnknownEffect(method.result);
  return {
    channel: method.channel,
    handler: (raw) =>
      decode(raw).pipe(
        Effect.mapError(method.invalidPayload),
        Effect.flatMap(method.handler),
        Effect.flatMap((result) => Effect.orDie(encode(result))),
      ),
  };
};

export interface DesktopSyncIpcMethodRegistration<
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: () => Effect.Effect<Result, E, R>;
}

/** A sync method whose result is encoded by schema; a result that does not encode is a defect. */
export const makeSyncIpcMethod = <
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopSyncIpcMethodRegistration<
    Result,
    EncodedResult,
    E,
    R,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopSyncIpcMethod<E, R | ResultEncodingServices> => {
  const encode = Schema.encodeUnknownEffect(method.result);
  return {
    channel: method.channel,
    handler: () => method.handler().pipe(Effect.flatMap((result) => Effect.orDie(encode(result)))),
  };
};
