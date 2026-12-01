import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { KeyValueStoreChanges } from "../platform/storageChanges.ts";

/** Where the theme preference is stored; the web client's boot script reads it before React. */
export const THEME_PREFERENCE_KEY = "toolspell:theme";

type PreferenceRuntime = Atom.AtomRuntime<
  KeyValueStore.KeyValueStore | KeyValueStoreChanges,
  unknown
>;

/**
 * One stored preference: `Atom.kvs`, which also takes the value another writer stores, such as
 * another tab. A value that no longer decodes, or a removed key, reads as the default there too.
 */
const preferenceAtom = <A, I>(options: {
  readonly runtime: PreferenceRuntime;
  readonly key: string;
  readonly schema: Schema.Codec<A, I>;
  readonly defaultValue: () => A;
}): Atom.Writable<A> => {
  const stored = Atom.kvs(options);
  const storedElsewhere = options.runtime
    .atom(
      Stream.unwrap(
        Effect.gen(function* () {
          const { changes } = yield* KeyValueStoreChanges;
          const store = KeyValueStore.toSchemaStore(
            yield* KeyValueStore.KeyValueStore,
            options.schema,
          );
          return changes.pipe(
            Stream.filter((key) => key === null || key === options.key),
            Stream.mapEffect(() =>
              store
                .get(options.key)
                .pipe(
                  Effect.map(Option.getOrElse(options.defaultValue)),
                  Effect.orElseSucceed(options.defaultValue),
                ),
            ),
          );
        }),
      ),
    )
    .pipe(Atom.withLabel(`${options.key}:elsewhere`));
  return Atom.writable(
    (get): A => {
      get.subscribe(storedElsewhere, (result) => {
        if (AsyncResult.isSuccess(result)) get.setSelf(result.value);
      });
      get.subscribe(stored, (value) => get.setSelf(value));
      return get.once(stored);
    },
    // `stored` may still hold a value from before another writer's, so a write that sets it back
    // would not reach this atom through it.
    (ctx, value: A) => {
      ctx.set(stored, value);
      ctx.setSelf(value);
    },
  ).pipe(Atom.keepAlive, Atom.withLabel(options.key));
};

/**
 * UI preferences that belong to this device, not to the server: a laptop and a phone may differ.
 * Each entry is its own key, and a value that no longer decodes (a removed theme, an older
 * format) reads as the default without touching the others. The platform supplies the store.
 */
export const makeDevicePreferences = <const ThemeId extends string>(options: {
  readonly runtime: PreferenceRuntime;
  readonly themeIds: ReadonlyArray<ThemeId>;
}) => ({
  /** `system` follows the OS appearance; anything else names a theme. */
  themeAtom: preferenceAtom({
    runtime: options.runtime,
    key: THEME_PREFERENCE_KEY,
    schema: Schema.Literals(["system", ...options.themeIds]),
    defaultValue: () => "system" as const,
  }),
  /**
   * Version skew notices the user dismissed, each keyed by environment, client and server version,
   * so a later update that differs again shows anew.
   * Adapted from T3 Code (MIT): apps/web/src/versionSkew.ts (version-mismatch dismissals).
   */
  dismissedVersionSkewAtom: preferenceAtom({
    runtime: options.runtime,
    key: "toolspell:version-skew-dismissals",
    schema: Schema.Array(Schema.String),
    defaultValue: (): ReadonlyArray<string> => [],
  }),
});
