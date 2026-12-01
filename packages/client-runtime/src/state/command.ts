// Adapted from T3 Code (MIT): packages/client-runtime/src/state/runtime.ts (AtomCommand and
// runAtomCommand).
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { safeErrorLogAttributes, type SafeErrorLogAttributes } from "../errors/safeLog.ts";

/** How a command ended: its value, or a cause that is a failure, a defect, or an interrupt. */
export type AtomCommandResult<A, E> = AsyncResult.Success<A, E> | AsyncResult.Failure<A, E>;

export interface AtomCommandOptions {
  /** Names the command in logs; defaults to the command's own label. */
  readonly label?: string;
  readonly reportFailure?: boolean;
  readonly reportDefect?: boolean;
  /** Aborting interrupts the run. */
  readonly signal?: AbortSignal | undefined;
}

/** Where failures go: the console in a client, a spy in tests. Only sanitized attributes reach it. */
export interface FailureReporter {
  readonly warn: (message: string, attributes: SafeErrorLogAttributes) => void;
  readonly error: (message: string, attributes: SafeErrorLogAttributes) => void;
}

const consoleReporter: FailureReporter = console;

export interface AtomCommand<W, A, E> {
  readonly label: string;
  /**
   * Runs on the calling fiber, so interrupting the caller stops the command. Code outside
   * Effect starts it with `runAtomCommand`.
   */
  readonly run: (registry: AtomRegistry.AtomRegistry, input: W) => Effect.Effect<A, E>;
}

export const squashAtomCommandFailure = (
  result: AsyncResult.Failure<unknown, unknown>,
): unknown => {
  const squashed = Cause.squash(result.cause);
  // A server `Effect.die("text")` decodes over RPC as a bare string; callers read `Error`s.
  return typeof squashed === "string" ? new Error(squashed) : squashed;
};

export const isAtomCommandInterrupted = (result: AtomCommandResult<unknown, unknown>): boolean =>
  AsyncResult.isFailure(result) && Cause.hasInterruptsOnly(result.cause);

/**
 * Logs how work ended: a defect as an error, a failure as a warning, an interrupt not at all.
 * Messages can carry paths or tokens, so only the error's sanitized attributes are logged.
 */
export const reportFailure = (
  label: string,
  cause: Cause.Cause<unknown>,
  options: Pick<AtomCommandOptions, "reportFailure" | "reportDefect"> = {},
  reporter: FailureReporter = consoleReporter,
): void => {
  if (Cause.hasInterruptsOnly(cause)) return;
  const squashed = Cause.squash(cause);
  const attributes = safeErrorLogAttributes(
    typeof squashed === "string" ? new Error(squashed) : squashed,
  );
  if (Cause.hasDies(cause)) {
    if (options.reportDefect ?? true) reporter.error(`[command] ${label} defected`, attributes);
  } else if (options.reportFailure ?? true) {
    reporter.warn(`[command] ${label} failed`, attributes);
  }
};

/** Starts a command from outside Effect and settles into a result; it never rejects. */
export const runAtomCommand = <W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  command: AtomCommand<W, A, E>,
  input: W,
  options: AtomCommandOptions = {},
  reporter: FailureReporter = consoleReporter,
): Promise<AtomCommandResult<A, E>> =>
  Effect.runPromiseExit(
    Effect.suspend(() => command.run(registry, input)),
    { signal: options.signal },
  ).then((exit) => {
    const result = AsyncResult.fromExit(exit);
    if (AsyncResult.isFailure(result)) {
      reportFailure(options.label ?? command.label, result.cause, options, reporter);
    }
    return result;
  });

/** Runs an effect on the calling fiber with the services of an atom runtime, mounted meanwhile. */
const provideAtomRuntime =
  <R, ER>(registry: AtomRegistry.AtomRegistry, runtime: Atom.AtomRuntime<R, ER>) =>
  <A, E>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | ER> =>
    Effect.scoped(
      AtomRegistry.mount(registry, runtime).pipe(
        Effect.andThen(AtomRegistry.getResult(registry, runtime)),
        Effect.flatMap((context) => Effect.provide(effect, context)),
      ),
    );

/** A command that runs with an atom runtime's services, in the registry it is started from. */
export const createRuntimeCommand = <R, ER, W, A, E>(
  runtime: Atom.AtomRuntime<R, ER>,
  options: {
    readonly label: string;
    readonly execute: (input: W, registry: AtomRegistry.AtomRegistry) => Effect.Effect<A, E, R>;
  },
): AtomCommand<W, A, E | ER> => ({
  label: options.label,
  run: (registry, input) =>
    Effect.suspend(() => options.execute(input, registry)).pipe(
      provideAtomRuntime(registry, runtime),
    ),
});
