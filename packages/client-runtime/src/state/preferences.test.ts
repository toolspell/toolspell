import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as KeyValueStoreChanges from "../platform/storageChanges.ts";
import { makeDevicePreferences, THEME_PREFERENCE_KEY } from "./preferences.ts";

const memoryStorage = (entries: Record<string, string>): Storage => {
  const map = new Map(Object.entries(entries));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  };
};

/** `changes` stands in for another tab's writes, which the platform reports. */
const setup = (
  entries: Record<string, string>,
  changes: Stream.Stream<string | null> = Stream.never,
) => {
  const storage = memoryStorage(entries);
  const preferences = makeDevicePreferences({
    runtime: Atom.runtime(
      Layer.merge(
        KeyValueStore.layerStorage(() => storage),
        KeyValueStoreChanges.layer({ changes }),
      ),
    ),
    themeIds: ["light", "dark"],
  });
  return { storage, registry: AtomRegistry.make(), preferences };
};

describe("device preferences", () => {
  // The first read must already be the stored value: the theme is applied from it at startup.
  it.each([
    { stored: undefined, expected: "system" },
    { stored: '"dark"', expected: "dark" },
    { stored: '"system"', expected: "system" },
    { stored: '"midnight"', expected: "system" },
    { stored: "dark", expected: "system" },
    { stored: '["dark"]', expected: "system" },
  ])("reads the theme $stored as $expected", ({ stored, expected }) => {
    const { registry, preferences } = setup(
      stored === undefined ? {} : { [THEME_PREFERENCE_KEY]: stored },
    );
    assert.strictEqual(registry.get(preferences.themeAtom), expected);
  });

  it("stores a chosen theme over a value that did not decode", () => {
    const { storage, registry, preferences } = setup({ [THEME_PREFERENCE_KEY]: "garbage" });
    registry.set(preferences.themeAtom, "dark");
    assert.strictEqual(registry.get(preferences.themeAtom), "dark");
    assert.strictEqual(storage.getItem(THEME_PREFERENCE_KEY), '"dark"');
  });

  it.effect.each([
    { name: "a new value", stored: '"dark"', change: THEME_PREFERENCE_KEY, expected: "dark" },
    { name: "a cleared store", stored: null, change: null, expected: "system" },
    {
      name: "a value that does not decode",
      stored: "garbage",
      change: THEME_PREFERENCE_KEY,
      expected: "system",
    },
  ])("takes $name another tab stored", (row) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<string | null>();
      const { storage, registry, preferences } = setup(
        { [THEME_PREFERENCE_KEY]: '"light"' },
        Stream.fromQueue(changes),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      assert.strictEqual(registry.get(preferences.themeAtom), "light");

      if (row.stored === null) storage.clear();
      else storage.setItem(THEME_PREFERENCE_KEY, row.stored);
      yield* Queue.offer(changes, row.change);
      const next = yield* AtomRegistry.toStream(registry, preferences.themeAtom).pipe(
        Stream.filter((theme) => theme !== "light"),
        Stream.runHead,
      );
      assert.deepStrictEqual(next, Option.some(row.expected));
    }),
  );

  it.effect("takes this tab's choice again after another tab's", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<string | null>();
      const { storage, registry, preferences } = setup({}, Stream.fromQueue(changes));
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.get(preferences.themeAtom);
      registry.set(preferences.themeAtom, "dark");

      storage.setItem(THEME_PREFERENCE_KEY, '"light"');
      yield* Queue.offer(changes, THEME_PREFERENCE_KEY);
      yield* AtomRegistry.toStream(registry, preferences.themeAtom).pipe(
        Stream.filter((theme) => theme === "light"),
        Stream.runHead,
      );

      registry.set(preferences.themeAtom, "dark");
      assert.strictEqual(registry.get(preferences.themeAtom), "dark");
      assert.strictEqual(storage.getItem(THEME_PREFERENCE_KEY), '"dark"');
    }),
  );
});
