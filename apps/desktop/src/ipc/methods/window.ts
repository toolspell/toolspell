// Adapted from T3 Code (MIT): apps/desktop/src/ipc/methods/window.ts.
import { DatabaseMigrationProgress } from "@toolspell/contracts";
import {
  DesktopExternalUrl,
  DesktopLocalBackend,
  DesktopRefusedBearerToken,
  DesktopThemeSource,
} from "@toolspell/contracts/desktopIpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class DesktopExternalUrlRejectedError extends Schema.TaggedError<DesktopExternalUrlRejectedError>()(
  "DesktopExternalUrlRejectedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Only http and https links open in the browser.";
  }
}

class DesktopThemeSourceRejectedError extends Schema.TaggedError<DesktopThemeSourceRejectedError>()(
  "DesktopThemeSourceRejectedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The theme must be system, light, or dark.";
  }
}

class DesktopRefusedBearerTokenRejectedError extends Schema.TaggedError<DesktopRefusedBearerTokenRejectedError>()(
  "DesktopRefusedBearerTokenRejectedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The refused token must be a token string.";
  }
}

class DesktopIpcPayloadRejectedError extends Schema.TaggedError<DesktopIpcPayloadRejectedError>()(
  "DesktopIpcPayloadRejectedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "This call takes no payload.";
  }
}

export const openExternal = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_EXTERNAL_CHANNEL,
  payload: DesktopExternalUrl,
  invalidPayload: (cause) => new DesktopExternalUrlRejectedError({ cause }),
  result: Schema.Void,
  handler: Effect.fn("DesktopIpc.window.openExternal")(function* (url) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.openExternal(url.href);
  }),
});

export const setTheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_THEME_CHANNEL,
  payload: DesktopThemeSource,
  invalidPayload: (cause) => new DesktopThemeSourceRejectedError({ cause }),
  result: Schema.Void,
  handler: Effect.fn("DesktopIpc.window.setTheme")(function* (source) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.setTheme(source);
  }),
});

/** Null until a run is ready, so the window sends nothing to a port another process may hold. */
export const getLocalBackend = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_LOCAL_BACKEND_CHANNEL,
  result: Schema.NullOr(DesktopLocalBackend),
  handler: Effect.fn("DesktopIpc.window.getLocalBackend")(function* () {
    const state = yield* DesktopState.DesktopState;
    return Option.getOrNull(yield* SubscriptionRef.get(state.readyBackend));
  }),
});

export const getBearerToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_BEARER_TOKEN_CHANNEL,
  payload: DesktopRefusedBearerToken,
  invalidPayload: (cause) => new DesktopRefusedBearerTokenRejectedError({ cause }),
  result: Schema.String,
  handler: Effect.fn("DesktopIpc.window.getBearerToken")(function* (refused) {
    const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
    const token = yield* localAuth.getBearerToken(Option.fromUndefinedOr(refused));
    return Redacted.value(token);
  }),
});

/** The web app shows it while it waits for the server; null once the upgrade is done. */
export const getDatabaseMigrationProgress = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_DATABASE_MIGRATION_PROGRESS_CHANNEL,
  payload: Schema.Undefined,
  invalidPayload: (cause) => new DesktopIpcPayloadRejectedError({ cause }),
  result: Schema.NullOr(DatabaseMigrationProgress),
  handler: Effect.fn("DesktopIpc.window.getDatabaseMigrationProgress")(function* () {
    const state = yield* DesktopState.DesktopState;
    return yield* SubscriptionRef.get(state.databaseMigrationProgress);
  }),
});
