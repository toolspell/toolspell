// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopObservability.ts.
// @effect-diagnostics nodeBuiltinImport:off - The exit event allows only synchronous writes.
import * as NodeFS from "node:fs";

import * as HostProcess from "@toolspell/shared/HostProcess";
import { makeRotatingFileSink } from "@toolspell/shared/logging";
import { type LocalFileTracerOptions, makeLocalFileTracer } from "@toolspell/shared/observability";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";

import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export const DESKTOP_LOG_FILE = "desktop.log";
const LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const LOG_FILE_MAX_FILES = 10;
const LOG_BATCH_WINDOW = Duration.millis(100);
const TRACE_BATCH_WINDOW = Duration.seconds(1);
/** What an error dialog shows of the server's output. */
const BACKEND_TAIL_CHARS = 4_000;

const encoder = new TextEncoder();

export type DesktopLogAnnotations = Record<string, unknown>;

type DesktopLog = (
  message: string,
  annotations?: DesktopLogAnnotations,
  /** The exact failure; annotations stay bounded. */
  cause?: Cause.Cause<unknown>,
) => Effect.Effect<void>;

export interface DesktopComponentLogger {
  readonly logInfo: DesktopLog;
  readonly logWarning: DesktopLog;
  readonly logError: DesktopLog;
}

export function makeComponentLogger(component: string): DesktopComponentLogger {
  const annotate = (effect: Effect.Effect<void>, annotations?: DesktopLogAnnotations) =>
    effect.pipe(Effect.annotateLogs({ component, ...annotations }));
  const withCause = (message: string, cause?: Cause.Cause<unknown>) =>
    cause === undefined ? [message] : [message, cause];
  return {
    logInfo: (message, annotations, cause) =>
      annotate(Effect.logInfo(...withCause(message, cause)), annotations),
    logWarning: (message, annotations, cause) =>
      annotate(Effect.logWarning(...withCause(message, cause)), annotations),
    logError: (message, annotations, cause) =>
      annotate(Effect.logError(...withCause(message, cause)), annotations),
  };
}

export interface LogFileOptions {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
}

/**
 * One logfmt line per entry, appended in batches. Closing the scope writes what is still
 * buffered, so a quit that waits for the app's scope loses no line; an exit that skips the quit
 * writes it synchronously in the process's exit event.
 */
export const makeFileLogger = Effect.fn("DesktopObservability.makeFileLogger")(function* (
  options: LogFileOptions,
): Effect.fn.Return<
  Logger.Logger<unknown, void>,
  never,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const sink = yield* makeRotatingFileSink(options).pipe(Effect.option);
  let buffered: Array<string> = [];
  // Lines a write has taken but not finished; an exit during that write still owes them.
  let inFlight: string | undefined;
  const take = () => {
    const lines = buffered;
    buffered = [];
    return lines.length === 0 ? undefined : `${lines.join("\n")}\n`;
  };
  const flush = Effect.uninterruptible(
    Effect.suspend(() => {
      const text = take();
      if (text === undefined || sink._tag === "None") return Effect.void;
      inFlight = text;
      return sink.value.write(encoder.encode(text)).pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            inFlight = undefined;
          }),
        ),
      );
    }),
  );
  const flusher = yield* Effect.sleep(LOG_BATCH_WINDOW).pipe(
    Effect.andThen(flush),
    Effect.forever,
    Effect.forkDetach,
  );
  // Nothing async completes in the exit event; past the rotating sink, as its last lines. An
  // in-flight write may have partly landed, so its lines can repeat, but none are lost.
  const flushSync = () => {
    const text = (inFlight ?? "") + (take() ?? "");
    inFlight = undefined;
    if (text === "" || sink._tag === "None") return;
    try {
      NodeFS.appendFileSync(options.filePath, text);
    } catch {}
  };
  const processEvents = yield* HostProcess.Events;
  yield* Effect.acquireRelease(
    Effect.sync(() => processEvents.on("exit", flushSync)),
    () => Effect.sync(() => processEvents.removeListener("exit", flushSync)),
  );
  // Finalizers run in reverse order, so the exit listener stays until this drain ends.
  yield* Effect.addFinalizer(() => Effect.andThen(Fiber.interrupt(flusher), flush));
  return Logger.map(Logger.formatLogFmt, (line) => {
    buffered.push(line);
  });
});

export class DesktopBackendOutputLog extends Context.Service<
  DesktopBackendOutputLog,
  {
    readonly path: string;
    readonly write: (stream: "stdout" | "stderr", chunk: Uint8Array) => Effect.Effect<void>;
    /** The last few thousand characters, cut so no half of a surrogate pair remains. */
    readonly tail: Effect.Effect<string>;
  }
>()("@toolspell/desktop/app/DesktopObservability/DesktopBackendOutputLog") {}

/**
 * The server's output on disk, its tail for error dialogs, and in development the terminal. Disk
 * writes go out in batches like the desktop log's; closing the scope writes what is buffered.
 */
export const makeBackendOutputLog = Effect.fn("DesktopObservability.makeBackendOutputLog")(
  function* (options: LogFileOptions & { readonly echo: boolean }) {
    // A full disk or an unwritable profile must not take the app down; the tail still works.
    const sink = yield* makeRotatingFileSink(options).pipe(Effect.option);
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    let tail = "";
    let buffered: Array<Uint8Array> = [];
    const flush = Effect.uninterruptible(
      Effect.suspend(() => {
        if (buffered.length === 0 || sink._tag === "None") return Effect.void;
        const chunks = buffered;
        buffered = [];
        const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        return sink.value.write(bytes).pipe(Effect.ignore);
      }),
    );
    const flusher = yield* Effect.sleep(LOG_BATCH_WINDOW).pipe(
      Effect.andThen(flush),
      Effect.forever,
      Effect.forkDetach,
    );
    // Waits for a flush in flight before writing the rest.
    yield* Effect.addFinalizer(() => Effect.andThen(Fiber.interrupt(flusher), flush));
    return DesktopBackendOutputLog.of({
      path: options.filePath,
      // Untraced: it runs for every chunk of output.
      write: Effect.fnUntraced(function* (stream, chunk) {
        tail = (tail + decoders[stream].decode(chunk, { stream: true })).slice(-BACKEND_TAIL_CHARS);
        if (options.echo) {
          yield* Effect.sync(() =>
            (stream === "stderr" ? process.stderr : process.stdout).write(chunk),
          );
        }
        if (sink._tag === "Some") buffered.push(chunk);
      }),
      tail: Effect.sync(() => tail.toWellFormed()),
    });
  },
);

const layerLogger = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
    const path = yield* Path.Path;
    const file = yield* makeFileLogger({
      filePath: path.join(identity.logDir, DESKTOP_LOG_FILE),
      maxBytes: LOG_FILE_MAX_BYTES,
      maxFiles: LOG_FILE_MAX_FILES,
    });
    // Development also echoes to the dev runner's terminal.
    const loggers = environment.isDevelopment
      ? [file, Logger.consolePretty(), Logger.tracerLogger]
      : [file, Logger.tracerLogger];
    return Logger.layer(loggers, { mergeWithExisting: false });
  }),
);

/** Spans go to a rotating file; when it cannot be opened, the current tracer stays. */
export const layerFileTracer = (options: LocalFileTracerOptions) =>
  Layer.unwrap(
    Effect.gen(function* () {
      // An unwritable logs directory must not take the app down.
      const tracer = yield* makeLocalFileTracer(options).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("The trace file could not be opened.", cause).pipe(
            Effect.annotateLogs({ component: "desktop-observability", filePath: options.filePath }),
          ),
        ),
        Effect.option,
      );
      return tracer._tag === "Some" ? Layer.succeed(Tracer.Tracer, tracer.value) : Layer.empty;
    }),
  );

const layerTracer = Layer.unwrap(
  Effect.gen(function* () {
    const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
    const path = yield* Path.Path;
    return layerFileTracer({
      filePath: path.join(identity.logDir, "desktop.trace.ndjson"),
      maxBytes: LOG_FILE_MAX_BYTES,
      maxFiles: LOG_FILE_MAX_FILES,
      batchWindow: TRACE_BATCH_WINDOW,
    });
  }),
);

const layerBackendOutputLog = Layer.effect(
  DesktopBackendOutputLog,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
    const path = yield* Path.Path;
    return yield* makeBackendOutputLog({
      filePath: path.join(identity.logDir, "server.log"),
      maxBytes: LOG_FILE_MAX_BYTES,
      maxFiles: LOG_FILE_MAX_FILES,
      echo: environment.isDevelopment,
    });
  }),
);

export const layer = Layer.mergeAll(layerLogger, layerTracer, layerBackendOutputLog);
