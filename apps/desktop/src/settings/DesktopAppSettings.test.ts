import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "./DesktopAppSettings.ts";

/** Settings in a fresh directory; `contents` is what the file holds before the app reads it. */
const withSettings = <A, E>(
  contents: string | undefined | { readonly directory: true },
  use: (input: {
    readonly settings: DesktopAppSettings.DesktopAppSettings["Service"];
    readonly settingsPath: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-settings-" });
    const settingsPath = path.join(directory, "desktop-settings.json");
    if (typeof contents === "string") yield* fs.writeFileString(settingsPath, contents);
    // A directory where the file should be: reading fails with something other than NotFound.
    else if (contents !== undefined) yield* fs.makeDirectory(settingsPath);
    const settings = yield* DesktopAppSettings.DesktopAppSettings.pipe(
      Effect.provide(
        DesktopAppSettings.layer.pipe(
          Layer.provide(DesktopEnvironment.layerTest({ desktopSettingsPath: settingsPath })),
        ),
      ),
    );
    return yield* use({ settings, settingsPath });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, Logger.layer([], { mergeWithExisting: false })),
    ),
  );

describe("DesktopAppSettings", () => {
  it.effect.each([
    { name: "no file", contents: undefined, theme: "system" },
    { name: "a saved theme", contents: '{"theme":"dark"}', theme: "dark" },
    { name: "a file that is not JSON", contents: "{theme: dark", theme: "system" },
    { name: "a theme this build does not know", contents: '{"theme":"sepia"}', theme: "system" },
    { name: "a document that is not an object", contents: '"dark"', theme: "system" },
  ])("loads $name as theme $theme", ({ contents, theme }) =>
    withSettings(contents, ({ settings }) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* settings.load).theme, theme);
        assert.strictEqual((yield* settings.get).theme, theme);
      }),
    ),
  );

  const bounds = { x: 80, y: 60, width: 1280, height: 840 };
  it.effect.each([
    {
      name: "saved bounds and maximized",
      contents: JSON.stringify({ mainWindowBounds: bounds, mainWindowMaximized: true }),
      mainWindowBounds: bounds,
      mainWindowMaximized: true,
    },
    {
      name: "bounds below the minimum size",
      contents: JSON.stringify({ mainWindowBounds: { ...bounds, width: 399 }, theme: "dark" }),
      mainWindowBounds: null,
      mainWindowMaximized: false,
    },
    {
      name: "maximized without bounds",
      contents: '{"mainWindowMaximized":true}',
      mainWindowBounds: null,
      mainWindowMaximized: false,
    },
  ])("loads $name", ({ contents, mainWindowBounds, mainWindowMaximized }) =>
    withSettings(contents, ({ settings }) =>
      Effect.gen(function* () {
        const loaded = yield* settings.load;
        assert.deepStrictEqual(loaded.mainWindowBounds, mainWindowBounds);
        assert.strictEqual(loaded.mainWindowMaximized, mainWindowMaximized);
      }),
    ),
  );

  it.effect("saves a changed theme through an atomic write, keeping only non-defaults", () =>
    withSettings('{"theme":"sepia"}', ({ settings, settingsPath }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* settings.load;
        assert.deepStrictEqual(yield* settings.setTheme("light"), {
          settings: { ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS, theme: "light" },
          changed: true,
        });
        assert.strictEqual(yield* fs.readFileString(settingsPath), '{"theme":"light"}\n');
        assert.isFalse((yield* settings.setTheme("light")).changed);
        yield* settings.setTheme("system");
        assert.strictEqual(yield* fs.readFileString(settingsPath), "{}\n");
        assert.isTrue((yield* settings.setMainWindowBounds(bounds, true)).changed);
        assert.isFalse((yield* settings.setMainWindowBounds({ ...bounds }, true)).changed);
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(settingsPath)), {
          mainWindowBounds: bounds,
          mainWindowMaximized: true,
        });
        // Nothing is left beside the file.
        assert.deepStrictEqual(yield* fs.readDirectory(path.dirname(settingsPath)), [
          "desktop-settings.json",
        ]);
      }),
    ),
  );

  it.effect("never overwrites a settings file it could not read", () =>
    withSettings({ directory: true }, ({ settings, settingsPath }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        assert.strictEqual((yield* settings.load).theme, "system");
        assert.isTrue((yield* settings.setTheme("dark")).changed);
        assert.strictEqual((yield* settings.get).theme, "dark");
        assert.strictEqual((yield* fs.stat(settingsPath)).type, "Directory");
      }),
    ),
  );
});
