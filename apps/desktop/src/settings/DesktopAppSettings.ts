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

/** What the desktop shell keeps between runs; the app's own preferences live with the server. */
export interface DesktopSettings {
  /** The theme the web app last chose, so the window opens in it before the app loads. */
  readonly theme: DesktopThemeSource;
}

export interface DesktopSettingsChange {
  readonly settings: DesktopSettings;
  readonly changed: boolean;
}

const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = { theme: "system" };

// A value this build cannot read drops only its own key, so the rest of the file still loads and
// is written back instead of every setting resetting to defaults.
const optionalReadableKey = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

const DesktopSettingsDocument = Schema.Struct({
  theme: optionalReadableKey(DesktopIpcSchemas.DesktopThemeSource),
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
  }
>()("@toolspell/desktop/settings/DesktopAppSettings") {}

const { logWarning } = makeComponentLogger("desktop-settings");

const normalizeDesktopSettingsDocument = (parsed: DesktopSettingsDocument): DesktopSettings => ({
  theme: parsed.theme ?? DEFAULT_DESKTOP_SETTINGS.theme,
});

/** Only values that differ from the defaults, so a later default reaches users who never chose. */
const toDesktopSettingsDocument = (settings: DesktopSettings): DesktopSettingsDocument => {
  const document: Mutable<DesktopSettingsDocument> = {};
  if (settings.theme !== DEFAULT_DESKTOP_SETTINGS.theme) document.theme = settings.theme;
  return document;
};

const setTheme = (settings: DesktopSettings, theme: DesktopThemeSource): DesktopSettings =>
  settings.theme === theme ? settings : { ...settings, theme };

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
  });
});

export const layer = Layer.effect(DesktopAppSettings, make);

export const layerTest = (initialSettings: DesktopSettings = DEFAULT_DESKTOP_SETTINGS) =>
  Layer.effect(
    DesktopAppSettings,
    Effect.gen(function* () {
      const settingsRef = yield* SynchronizedRef.make(initialSettings);
      return DesktopAppSettings.of({
        get: SynchronizedRef.get(settingsRef),
        load: SynchronizedRef.get(settingsRef),
        setTheme: Effect.fn("DesktopAppSettings.setTheme")(function (theme) {
          return SynchronizedRef.modify(settingsRef, (settings) => {
            const next = setTheme(settings, theme);
            return [{ settings: next, changed: next !== settings }, next] as const;
          });
        }),
      });
    }),
  );
