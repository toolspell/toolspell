// Adapted from T3 Code (MIT): apps/desktop/src/settings/DesktopAppSettings.ts.
import type { DesktopThemeSource } from "@toolspell/contracts/desktop";
import * as DesktopIpcSchemas from "@toolspell/contracts/desktopIpc";
import { writeFileStringAtomically } from "@toolspell/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";

// Fits half and third tiles of common scaled displays (down to 480x432 DIP) on Wayland, where
// Electron's client-side frame adds 32x42 DIP to the enforced minimum.
export const MIN_MAIN_WINDOW_SIZE = { width: 400, height: 360 } as const;
export const DEFAULT_MAIN_WINDOW_SIZE = { width: 1100, height: 780 } as const;

export const DesktopWindowBounds = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.width)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.height)),
});
export type DesktopWindowBounds = typeof DesktopWindowBounds.Type;
/** None for bounds a window may report but the settings cannot hold, such as a minimized one's. */
export const decodeMainWindowBounds = Schema.decodeUnknownOption(DesktopWindowBounds);
const windowBoundsEquivalence = Schema.toEquivalence(DesktopWindowBounds);

/** What the desktop shell keeps between runs; the app's own preferences live with the server. */
export interface DesktopSettings {
  /** The theme the web app last chose, so the window opens in it before the app loads. */
  readonly theme: DesktopThemeSource;
  /** The main window's normal (not maximized) bounds when it last moved or closed. */
  readonly mainWindowBounds: DesktopWindowBounds | null;
  readonly mainWindowMaximized: boolean;
}

export interface DesktopSettingsChange {
  readonly settings: DesktopSettings;
  readonly changed: boolean;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  theme: "system",
  mainWindowBounds: null,
  mainWindowMaximized: false,
};

// A value this build cannot read drops only its own key, so the rest of the file still loads and
// is written back instead of every setting resetting to defaults.
const optionalReadableKey = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

const DesktopSettingsDocument = Schema.Struct({
  theme: optionalReadableKey(DesktopIpcSchemas.DesktopThemeSource),
  mainWindowBounds: optionalReadableKey(DesktopWindowBounds),
  mainWindowMaximized: optionalReadableKey(Schema.Boolean),
});
type DesktopSettingsDocument = typeof DesktopSettingsDocument.Type;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const DesktopSettingsJson = Schema.fromJsonString(DesktopSettingsDocument);
const decodeDesktopSettingsJson = Schema.decodeEffect(DesktopSettingsJson);
const encodeDesktopSettingsJson = Schema.encodeSync(DesktopSettingsJson);

export class DesktopSettingsWriteError extends Schema.TaggedError<DesktopSettingsWriteError>()(
  "DesktopSettingsWriteError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not save the desktop settings to ${this.path}.`;
  }
}

export class DesktopAppSettings extends Context.Service<
  DesktopAppSettings,
  {
    /** Reads the file once at startup; until then `get` returns the defaults. */
    readonly load: Effect.Effect<DesktopSettings>;
    readonly get: Effect.Effect<DesktopSettings>;
    readonly setTheme: (
      theme: DesktopThemeSource,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setMainWindowBounds: (
      bounds: DesktopWindowBounds,
      isMaximized: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
  }
>()("@toolspell/desktop/settings/DesktopAppSettings") {}

const { logWarning } = makeComponentLogger("desktop-settings");

const normalizeDesktopSettingsDocument = (parsed: DesktopSettingsDocument): DesktopSettings => {
  const mainWindowBounds = parsed.mainWindowBounds ?? null;
  return {
    theme: parsed.theme ?? DEFAULT_DESKTOP_SETTINGS.theme,
    mainWindowBounds,
    mainWindowMaximized: mainWindowBounds !== null && parsed.mainWindowMaximized === true,
  };
};

/** Only values that differ from the defaults, so a later default reaches users who never chose. */
const toDesktopSettingsDocument = (settings: DesktopSettings): DesktopSettingsDocument => {
  const document: Mutable<DesktopSettingsDocument> = {};
  if (settings.theme !== DEFAULT_DESKTOP_SETTINGS.theme) document.theme = settings.theme;
  if (settings.mainWindowBounds !== null) document.mainWindowBounds = settings.mainWindowBounds;
  if (settings.mainWindowMaximized) document.mainWindowMaximized = true;
  return document;
};

const setTheme = (settings: DesktopSettings, theme: DesktopThemeSource): DesktopSettings =>
  settings.theme === theme ? settings : { ...settings, theme };

const setMainWindowBounds = (
  settings: DesktopSettings,
  bounds: DesktopWindowBounds,
  isMaximized: boolean,
): DesktopSettings =>
  settings.mainWindowBounds !== null &&
  windowBoundsEquivalence(settings.mainWindowBounds, bounds) &&
  settings.mainWindowMaximized === isMaximized
    ? settings
    : { ...settings, mainWindowBounds: bounds, mainWindowMaximized: isMaximized };

// Fails only when the file may exist but could not be read; a missing or malformed file means defaults.
const readSettings = (
  fileSystem: FileSystem.FileSystem,
  settingsPath: string,
): Effect.Effect<DesktopSettings, PlatformError.PlatformError> =>
  fileSystem.readFileString(settingsPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(DEFAULT_DESKTOP_SETTINGS),
        onSome: (raw) =>
          decodeDesktopSettingsJson(raw).pipe(
            Effect.map(normalizeDesktopSettingsDocument),
            Effect.orElseSucceed(() => DEFAULT_DESKTOP_SETTINGS),
          ),
      }),
    ),
  );

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsPath = environment.desktopSettingsPath;
  const settingsRef = yield* SynchronizedRef.make(DEFAULT_DESKTOP_SETTINGS);
  // Writing over a settings file we could not read would erase the preferences it holds.
  const persistenceEnabled = yield* Ref.make(true);

  const write = (settings: DesktopSettings) =>
    writeFileStringAtomically({
      filePath: settingsPath,
      contents: `${encodeDesktopSettingsJson(toDesktopSettingsDocument(settings))}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new DesktopSettingsWriteError({ path: settingsPath, cause })),
    );

  const persist = (
    update: (settings: DesktopSettings) => DesktopSettings,
  ): Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError> =>
    SynchronizedRef.modifyEffect(
      settingsRef,
      (
        settings,
      ): Effect.Effect<
        readonly [DesktopSettingsChange, DesktopSettings],
        DesktopSettingsWriteError
      > => {
        const next = update(settings);
        if (next === settings) return Effect.succeed([{ settings, changed: false }, settings]);
        return Ref.get(persistenceEnabled).pipe(
          Effect.flatMap((enabled) => (enabled ? write(next) : Effect.void)),
          Effect.as([{ settings: next, changed: true }, next] as const),
        );
      },
    );

  return DesktopAppSettings.of({
    get: SynchronizedRef.get(settingsRef),
    load: Effect.gen(function* () {
      const settings = yield* readSettings(fileSystem, settingsPath).pipe(
        Effect.catch((error) =>
          logWarning("Could not read the desktop settings; using defaults without saving.", {
            error,
          }).pipe(
            Effect.andThen(Ref.set(persistenceEnabled, false)),
            Effect.as(DEFAULT_DESKTOP_SETTINGS),
          ),
        ),
      );
      return yield* SynchronizedRef.setAndGet(settingsRef, settings);
    }).pipe(Effect.withSpan("DesktopAppSettings.load")),
    setTheme: Effect.fn("DesktopAppSettings.setTheme")(function* (theme) {
      yield* Effect.annotateCurrentSpan({ theme });
      return yield* persist((settings) => setTheme(settings, theme));
    }),
    setMainWindowBounds: Effect.fn("DesktopAppSettings.setMainWindowBounds")(
      function* (bounds, isMaximized) {
        yield* Effect.annotateCurrentSpan({ ...bounds, isMaximized });
        return yield* persist((settings) => setMainWindowBounds(settings, bounds, isMaximized));
      },
    ),
  });
});

export const layer = Layer.effect(DesktopAppSettings, make);

export const layerTest = (initialSettings: DesktopSettings = DEFAULT_DESKTOP_SETTINGS) =>
  Layer.effect(
    DesktopAppSettings,
    Effect.gen(function* () {
      const settingsRef = yield* SynchronizedRef.make(initialSettings);
      const update = (f: (settings: DesktopSettings) => DesktopSettings) =>
        SynchronizedRef.modify(settingsRef, (settings) => {
          const next = f(settings);
          return [{ settings: next, changed: next !== settings }, next] as const;
        });
      return DesktopAppSettings.of({
        get: SynchronizedRef.get(settingsRef),
        load: SynchronizedRef.get(settingsRef),
        setTheme: Effect.fn("DesktopAppSettings.setTheme")(function (theme) {
          return update((settings) => setTheme(settings, theme));
        }),
        setMainWindowBounds: Effect.fn("DesktopAppSettings.setMainWindowBounds")(
          function (bounds, isMaximized) {
            return update((settings) => setMainWindowBounds(settings, bounds, isMaximized));
          },
        ),
      });
    }),
  );
