// Adapted from T3 Code (MIT): apps/desktop/src/window/DesktopApplicationMenu.ts.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";

export class DesktopApplicationMenu extends Context.Service<
  DesktopApplicationMenu,
  { readonly configure: Effect.Effect<void> }
>()("@toolspell/desktop/window/DesktopApplicationMenu") {}

type MenuItems = Array<Electron.MenuItemConstructorOptions>;

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronMenu = yield* ElectronMenu.ElectronMenu;

  /** Replaces Electron's default menu, whose Help points at Electron and whose Window menu has Ctrl+W. */
  const configure = Effect.gen(function* () {
    const mac = environment.platform === "darwin";
    const developer: MenuItems = environment.isDevelopment
      ? [
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
        ]
      : [];
    const appMenu: Electron.MenuItemConstructorOptions = mac
      ? {
          label: environment.appName,
          submenu: [
            { role: "about" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        }
      : { label: "File", submenu: [{ role: "quit" }] };
    // Off macOS the last window closing quits the app, so nothing binds Ctrl+W to close.
    const windowItems: MenuItems = mac
      ? [
          { role: "minimize" },
          { role: "zoom" },
          { role: "close" },
          { type: "separator" },
          { role: "front" },
        ]
      : [{ role: "minimize" }];
    yield* electronMenu.setApplicationMenu([
      appMenu,
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          ...developer,
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { label: "Window", submenu: windowItems },
    ]);
  }).pipe(Effect.withSpan("DesktopApplicationMenu.configure"));

  return DesktopApplicationMenu.of({ configure });
});

export const layer = Layer.effect(DesktopApplicationMenu, make);
