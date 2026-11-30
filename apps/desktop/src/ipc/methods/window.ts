// Adapted from T3 Code (MIT): apps/desktop/src/ipc/methods/window.ts.
import { DesktopExternalUrl, DesktopThemeSource } from "@toolspell/contracts/desktopIpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
