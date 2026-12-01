// Adapted from T3 Code (MIT): apps/desktop/src/electron/ElectronMenu.ts.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

class ElectronMenuOperationError extends Schema.TaggedError<ElectronMenuOperationError>()(
  "ElectronMenuOperationError",
  {
    operation: Schema.Literals(["set-application-menu", "popup-template"]),
    windowId: Schema.NullOr(Schema.Number),
    itemCount: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const window = this.windowId === null ? "" : ` for window ${this.windowId}`;
    return `Electron menu operation "${this.operation}" failed${window} with ${this.itemCount} items.`;
  }
}

export class ElectronMenu extends Context.Service<
  ElectronMenu,
  {
    readonly setApplicationMenu: (
      template: ReadonlyArray<Electron.MenuItemConstructorOptions>,
    ) => Effect.Effect<void>;
    /** Pops the menu up over `window`; an empty template shows nothing. */
    readonly popupTemplate: (input: {
      readonly window: Electron.BrowserWindow;
      readonly template: ReadonlyArray<Electron.MenuItemConstructorOptions>;
    }) => Effect.Effect<void>;
  }
>()("@toolspell/desktop/electron/ElectronMenu") {}

const make = ElectronMenu.of({
  setApplicationMenu: Effect.fn("ElectronMenu.setApplicationMenu")(function (template) {
    return Effect.try({
      try: () => Electron.Menu.setApplicationMenu(Electron.Menu.buildFromTemplate([...template])),
      catch: (cause) =>
        new ElectronMenuOperationError({
          operation: "set-application-menu",
          windowId: null,
          itemCount: template.length,
          cause,
        }),
    }).pipe(Effect.orDie);
  }),
  popupTemplate: Effect.fn("ElectronMenu.popupTemplate")(function (input) {
    return input.template.length === 0
      ? Effect.void
      : Effect.try({
          try: () =>
            Electron.Menu.buildFromTemplate([...input.template]).popup({ window: input.window }),
          catch: (cause) =>
            new ElectronMenuOperationError({
              operation: "popup-template",
              windowId: input.window.id,
              itemCount: input.template.length,
              cause,
            }),
        }).pipe(Effect.orDie);
  }),
});

export const layer = Layer.succeed(ElectronMenu, make);
