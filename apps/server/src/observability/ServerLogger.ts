// Adapted from T3 Code (MIT): apps/server/src/serverLogger.ts.
import { redactCauseCredentials, redactCredentials } from "@toolspell/shared/observability";
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as LogLevel from "effect/LogLevel";
import * as Redactable from "effect/Redactable";
import * as References from "effect/References";

/** Logs reach the console and OTLP without the credentials an HTTP error can carry in its URL. */
const redactingCredentials = <Output>(logger: Logger.Logger<unknown, Output>) =>
  Logger.make<unknown, Output>((options) =>
    logger.log({ ...options, cause: redactCauseCredentials(options.cause) }),
  );

const readable = (value: unknown) =>
  Cause.isCause(value)
    ? redactCredentials(Cause.pretty(value))
    : value instanceof Error
      ? redactCredentials(Cause.pretty(Cause.die(value)))
      : undefined;

// consolePretty prints a Cause or error passed as a message, or as a field of one, through
// util.inspect, which collapses it; print it as Cause.pretty does a log's own cause.
const readableCauses = (value: unknown): unknown => {
  const direct = readable(value);
  if (direct !== undefined) return direct;
  if (typeof value !== "object" || value === null) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  // A message with its own redaction hook already decides how it prints.
  if (Redactable.isRedactable(value)) return value;
  // Descriptors keep symbols and never run getters.
  const descriptors = Object.getOwnPropertyDescriptors(value);
  let changed = false;
  for (const descriptor of Object.values(descriptors)) {
    if (!("value" in descriptor)) continue;
    const rendered = readable(descriptor.value);
    if (rendered === undefined) continue;
    descriptor.value = rendered;
    changed = true;
  }
  return changed ? Object.create(prototype, descriptors) : value;
};

const consoleLogger = (): Logger.Logger<unknown, void> => {
  const pretty = redactingCredentials(Logger.consolePretty());
  return Logger.make((options) =>
    pretty.log({
      ...options,
      message: Array.isArray(options.message)
        ? options.message.map(readableCauses)
        : readableCauses(options.message),
    }),
  );
};

/**
 * The server's loggers, replacing Effect's defaults, at `logLevel` and above. A log inside a span
 * also becomes its event in the trace file, unless an OTLP logger takes it as a log record.
 */
export const layer = (options: {
  readonly logLevel: LogLevel.LogLevel;
  readonly otlpLogger?: Logger.Logger<unknown, unknown> | undefined;
}) =>
  Layer.mergeAll(
    Logger.layer(
      options.otlpLogger === undefined
        ? [consoleLogger(), Logger.tracerLogger]
        : [consoleLogger(), redactingCredentials(options.otlpLogger)],
      { mergeWithExisting: false },
    ),
    Layer.succeed(References.MinimumLogLevel, options.logLevel),
  );
