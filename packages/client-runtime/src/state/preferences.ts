import type * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

/** Where the theme preference is stored; the web client's boot script reads it before React. */
export const THEME_PREFERENCE_KEY = "toolspell:theme";

/**
 * UI preferences that belong to this device, not to the server: a laptop and a phone may differ.
 * Each entry is its own key, and a value that no longer decodes (a removed theme, an older
 * format) reads as the default without touching the others. The platform supplies the store.
 */
export const makeDevicePreferences = <const ThemeId extends string>(options: {
  readonly runtime: Atom.AtomRuntime<KeyValueStore.KeyValueStore, unknown>;
  readonly themeIds: ReadonlyArray<ThemeId>;
}) => ({
  /** `system` follows the OS appearance; anything else names a theme. */
  themeAtom: Atom.kvs({
    runtime: options.runtime,
    key: THEME_PREFERENCE_KEY,
    schema: Schema.Literals(["system", ...options.themeIds]),
    defaultValue: () => "system" as const,
  }).pipe(Atom.keepAlive),
});
