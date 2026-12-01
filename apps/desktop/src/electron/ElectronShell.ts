// Adapted from T3 Code (MIT): apps/desktop/src/electron/ElectronShell.ts.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

/** The link is the user's own and goes back to the window that asked, so the message names it. */
export class ElectronShellOpenExternalError extends Schema.TaggedError<ElectronShellOpenExternalError>()(
  "ElectronShellOpenExternalError",
  {
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The system could not open ${this.url}.`;
  }
}

export class ElectronShell extends Context.Service<
  ElectronShell,
  {
    /** Callers parse the URL first; only http(s) may leave the app. */
    readonly openExternal: (url: string) => Effect.Effect<void, ElectronShellOpenExternalError>;
    readonly copyText: (text: string) => Effect.Effect<void>;
  }
>()("@toolspell/desktop/electron/ElectronShell") {}

const make = ElectronShell.of({
  openExternal: Effect.fn("ElectronShell.openExternal")(function (url) {
    return Effect.tryPromise({
      try: () => Electron.shell.openExternal(url),
      catch: (cause) => new ElectronShellOpenExternalError({ url, cause }),
    });
  }),
  copyText: Effect.fn("ElectronShell.copyText")(function (text) {
    // A clipboard the OS refuses to write is not worth an error in a context menu.
    return Effect.promise(() => Electron.clipboard.writeText(text).catch(() => {}));
  }),
});

export const layer = Layer.succeed(ElectronShell, make);
