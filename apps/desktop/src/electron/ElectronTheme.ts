// Adapted from T3 Code (MIT): apps/desktop/src/electron/ElectronTheme.ts.
import type { DesktopThemeSource } from "@toolspell/contracts/desktop";
import * as DesktopIpcSchemas from "@toolspell/contracts/desktopIpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";

export class ElectronThemeSetSourceError extends Schema.TaggedError<ElectronThemeSetSourceError>()(
  "ElectronThemeSetSourceError",
  {
    source: DesktopIpcSchemas.DesktopThemeSource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to set the Electron theme source to ${this.source}.`;
  }
}

export class ElectronTheme extends Context.Service<
  ElectronTheme,
  {
    readonly source: Effect.Effect<DesktopThemeSource>;
    readonly shouldUseDarkColors: Effect.Effect<boolean>;
    readonly setSource: (
      source: DesktopThemeSource,
    ) => Effect.Effect<void, ElectronThemeSetSourceError>;
    readonly onUpdated: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@toolspell/desktop/electron/ElectronTheme") {}

const make = ElectronTheme.of({
  source: Effect.sync(() => Electron.nativeTheme.themeSource),
  shouldUseDarkColors: Effect.sync(() => Electron.nativeTheme.shouldUseDarkColors),
  setSource: Effect.fn("ElectronTheme.setSource")(function (source) {
    return Effect.try({
      try: () => {
        Electron.nativeTheme.themeSource = source;
      },
      catch: (cause) => new ElectronThemeSetSourceError({ source, cause }),
    });
  }),
  onUpdated: Effect.fn("ElectronTheme.onUpdated")(function (listener) {
    return Effect.acquireRelease(
      Effect.sync(() => {
        Electron.nativeTheme.on("updated", listener);
      }),
      () =>
        Effect.sync(() => {
          Electron.nativeTheme.removeListener("updated", listener);
        }),
    );
  }),
});

export const layer = Layer.succeed(ElectronTheme, make);
