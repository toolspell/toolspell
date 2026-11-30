// Adapted from T3 Code (MIT): apps/desktop/src/electron/ElectronWindow.ts.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

export class ElectronWindowCreateError extends Schema.TaggedError<ElectronWindowCreateError>()(
  "ElectronWindowCreateError",
  {
    title: Schema.NullOr(Schema.String),
    width: Schema.NullOr(Schema.Number),
    height: Schema.NullOr(Schema.Number),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const title = this.title === null ? "" : ` "${this.title}"`;
    const dimensions =
      this.width === null || this.height === null ? "" : ` (${this.width}x${this.height})`;
    return `Failed to create Electron BrowserWindow${title}${dimensions}.`;
  }
}

class ElectronWindowOperationError extends Schema.TaggedError<ElectronWindowOperationError>()(
  "ElectronWindowOperationError",
  {
    operation: Schema.Literals([
      "list-windows",
      "inspect-window",
      "destroy-window",
      "list-displays",
    ]),
    windowId: Schema.NullOr(Schema.Number),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const window = this.windowId === null ? "" : ` for window ${this.windowId}`;
    return `Electron window operation "${this.operation}" failed${window}.`;
  }
}

export class ElectronWindow extends Context.Service<
  ElectronWindow,
  {
    readonly create: (
      options: Electron.BrowserWindowConstructorOptions,
    ) => Effect.Effect<Electron.BrowserWindow, ElectronWindowCreateError>;
    /** The main window while it is open. */
    readonly main: Effect.Effect<Option.Option<Electron.BrowserWindow>>;
    readonly setMain: (window: Electron.BrowserWindow) => Effect.Effect<void>;
    /** Forgets `window` if it is still the main one. */
    readonly clearMain: (window: Electron.BrowserWindow) => Effect.Effect<void>;
    readonly destroyAll: Effect.Effect<void>;
    /** The bounds of every connected display. */
    readonly displays: Effect.Effect<
      ReadonlyArray<Electron.Rectangle>,
      ElectronWindowOperationError
    >;
  }
>()("@toolspell/desktop/electron/ElectronWindow") {}

const isWindowDestroyed = (window: Electron.BrowserWindow) =>
  Effect.try({
    try: () => window.isDestroyed(),
    catch: (cause) =>
      new ElectronWindowOperationError({ operation: "inspect-window", windowId: null, cause }),
  }).pipe(Effect.orDie);

const make = Effect.gen(function* () {
  const mainWindow = yield* Ref.make(Option.none<Electron.BrowserWindow>());

  return ElectronWindow.of({
    create: Effect.fn("ElectronWindow.create")(function (options) {
      return Effect.try({
        try: () => new Electron.BrowserWindow(options),
        catch: (cause) =>
          new ElectronWindowCreateError({
            title: options.title ?? null,
            width: options.width ?? null,
            height: options.height ?? null,
            cause,
          }),
      });
    }),
    main: Effect.gen(function* () {
      const main = yield* Ref.get(mainWindow);
      if (Option.isNone(main) || (yield* isWindowDestroyed(main.value))) {
        return Option.none<Electron.BrowserWindow>();
      }
      return main;
    }),
    setMain: Effect.fn("ElectronWindow.setMain")(function (window) {
      return Ref.set(mainWindow, Option.some(window));
    }),
    clearMain: Effect.fn("ElectronWindow.clearMain")(function (window) {
      return Ref.update(mainWindow, (current) =>
        Option.isSome(current) && current.value === window ? Option.none() : current,
      );
    }),
    destroyAll: Effect.gen(function* () {
      const windows = yield* Effect.try({
        try: () => Electron.BrowserWindow.getAllWindows(),
        catch: (cause) =>
          new ElectronWindowOperationError({ operation: "list-windows", windowId: null, cause }),
      });
      for (const window of windows) {
        yield* Effect.try({
          try: () => window.destroy(),
          catch: (cause) =>
            new ElectronWindowOperationError({
              operation: "destroy-window",
              windowId: window.id,
              cause,
            }),
        });
      }
    }).pipe(Effect.orDie, Effect.withSpan("ElectronWindow.destroyAll")),
    displays: Effect.try({
      try: () => Electron.screen.getAllDisplays().map((display) => display.bounds),
      catch: (cause) =>
        new ElectronWindowOperationError({ operation: "list-displays", windowId: null, cause }),
    }),
  });
});

export const layer = Layer.effect(ElectronWindow, make);
