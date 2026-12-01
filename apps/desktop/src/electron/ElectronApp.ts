// Adapted from T3 Code (MIT): apps/desktop/src/electron/ElectronApp.ts.
// @effect-diagnostics nodeBuiltinImport:off - `--version` writes before any runtime exists, and synchronously so the line is out before Electron exits.
import * as NodeFS from "node:fs";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";

export interface ElectronAppMetadata {
  readonly appVersion: string;
  readonly appPath: string;
  readonly appDataPath: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly electronVersion: string;
}

type ElectronPathName = Parameters<Electron.App["getPath"]>[0];

export class ElectronAppMetadataReadError extends Schema.TaggedError<ElectronAppMetadataReadError>()(
  "ElectronAppMetadataReadError",
  {
    property: Schema.Literals(["app-version", "app-path", "app-data-path"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read Electron app metadata property "${this.property}".`;
  }
}

export class ElectronAppPathError extends Schema.TaggedError<ElectronAppPathError>()(
  "ElectronAppPathError",
  {
    pathName: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron has no "${this.pathName}" path.`;
  }
}

export class ElectronAppWhenReadyError extends Schema.TaggedError<ElectronAppWhenReadyError>()(
  "ElectronAppWhenReadyError",
  {
    isPackaged: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to wait for the Electron app to become ready (packaged: ${this.isPackaged}).`;
  }
}

export class ElectronApp extends Context.Service<
  ElectronApp,
  {
    readonly metadata: Effect.Effect<ElectronAppMetadata, ElectronAppMetadataReadError>;
    readonly getPath: (name: ElectronPathName) => Effect.Effect<string, ElectronAppPathError>;
    readonly whenReady: Effect.Effect<void, ElectronAppWhenReadyError>;
    readonly requestSingleInstanceLock: Effect.Effect<boolean>;
    readonly quit: Effect.Effect<void>;
    /** Ends the app at once, without before-quit. */
    readonly exit: (code: number) => Effect.Effect<void>;
    readonly setPath: (name: ElectronPathName, path: string) => Effect.Effect<void>;
    /** Without a path, Electron picks its platform default. */
    readonly setAppLogsPath: (path: string | undefined) => Effect.Effect<void>;
    readonly setName: (name: string) => Effect.Effect<void>;
    readonly setAboutPanelOptions: (
      options: Electron.AboutPanelOptionsOptions,
    ) => Effect.Effect<void>;
    readonly setActivationPolicy: (
      policy: Parameters<Electron.App["setActivationPolicy"]>[0],
    ) => Effect.Effect<void>;
    readonly setDockIcon: (iconPath: string) => Effect.Effect<void>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@toolspell/desktop/electron/ElectronApp") {}

// Generic over the listener's arguments, which Effect.fn cannot keep.
const addScopedAppListener = <Args extends ReadonlyArray<unknown>>(
  eventName: string,
  listener: (...args: Args) => void,
): Effect.Effect<void, never, Scope.Scope> => {
  // Electron types each event name with its own listener signature.
  const app = Electron.app as unknown as NodeJS.EventEmitter;
  const untyped = listener as unknown as (...args: Array<unknown>) => void;
  return Effect.acquireRelease(
    Effect.sync(() => {
      app.on(eventName, untyped);
    }),
    () =>
      Effect.sync(() => {
        app.removeListener(eventName, untyped);
      }),
  );
};

const readMetadata = <A>(property: ElectronAppMetadataReadError["property"], read: () => A) =>
  Effect.try({
    try: read,
    catch: (cause) => new ElectronAppMetadataReadError({ property, cause }),
  });

const make = ElectronApp.of({
  metadata: Effect.gen(function* () {
    return {
      appVersion: yield* readMetadata("app-version", () => Electron.app.getVersion()),
      appPath: yield* readMetadata("app-path", () => Electron.app.getAppPath()),
      appDataPath: yield* readMetadata("app-data-path", () => Electron.app.getPath("appData")),
      isPackaged: Electron.app.isPackaged,
      resourcesPath: process.resourcesPath,
      electronVersion: process.versions.electron ?? "unknown",
    };
  }),
  getPath: Effect.fn("ElectronApp.getPath")(function (name) {
    return Effect.try({
      try: () => Electron.app.getPath(name),
      catch: (cause) => new ElectronAppPathError({ pathName: name, cause }),
    });
  }),
  whenReady: Effect.gen(function* () {
    const isPackaged = Electron.app.isPackaged;
    yield* Effect.tryPromise({
      try: () => Electron.app.whenReady(),
      catch: (cause) => new ElectronAppWhenReadyError({ isPackaged, cause }),
    });
  }),
  requestSingleInstanceLock: Effect.sync(() => Electron.app.requestSingleInstanceLock()),
  quit: Effect.sync(() => {
    Electron.app.quit();
  }),
  exit: Effect.fn("ElectronApp.exit")(function (code) {
    return Effect.sync(() => {
      Electron.app.exit(code);
    });
  }),
  setPath: Effect.fn("ElectronApp.setPath")(function (name, path) {
    return Effect.sync(() => {
      Electron.app.setPath(name, path);
    });
  }),
  setAppLogsPath: Effect.fn("ElectronApp.setAppLogsPath")(function (path) {
    return Effect.sync(() => {
      Electron.app.setAppLogsPath(path);
    });
  }),
  setName: Effect.fn("ElectronApp.setName")(function (name) {
    return Effect.sync(() => {
      Electron.app.setName(name);
    });
  }),
  setAboutPanelOptions: Effect.fn("ElectronApp.setAboutPanelOptions")(function (options) {
    return Effect.sync(() => {
      Electron.app.setAboutPanelOptions(options);
    });
  }),
  setActivationPolicy: Effect.fn("ElectronApp.setActivationPolicy")(function (policy) {
    return Effect.sync(() => {
      Electron.app.setActivationPolicy(policy);
    });
  }),
  setDockIcon: Effect.fn("ElectronApp.setDockIcon")(function (iconPath) {
    return Effect.sync(() => {
      Electron.app.dock?.setIcon(iconPath);
    });
  }),
  on: addScopedAppListener,
});

export const layer = Layer.succeed(ElectronApp, make);

const writeStdout = (text: string) => {
  NodeFS.writeSync(process.stdout.fd, text);
};

/** For `--version`: prints the app's version and exits, before the runtime or any window starts. */
export const exitWithVersion = (write: (text: string) => void = writeStdout) => {
  try {
    write(`${Electron.app.getVersion()}\n`);
  } catch (error) {
    // A reader that closed the pipe, such as `head`, already has what it wanted.
    if (!(error instanceof Error && "code" in error && error.code === "EPIPE")) throw error;
  }
  Electron.app.exit(0);
};
