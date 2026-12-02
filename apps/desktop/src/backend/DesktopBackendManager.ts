// Runs the bundled server, restarts it when it dies, and stops it on quit. Adapted from T3 Code
// (MIT): apps/desktop/src/backend/DesktopBackendManager.ts.
import type { DatabaseMigrationProgress } from "@toolspell/contracts";
import {
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@toolspell/contracts/desktopBootstrap";
import {
  databaseMigrationProgress,
  isRunningDatabaseMigrations,
} from "@toolspell/shared/databaseMigrationLog";
import { currentDesktopBootstrapToken } from "@toolspell/shared/desktopBootstrapToken";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import { LOOPBACK } from "./port.ts";
import { checkReadySignal, DesktopBackendReadySignalError, READY_TIMEOUT } from "./readiness.ts";
import { decideRestart } from "./restartPolicy.ts";

const BOOTSTRAP_FD = 3;
const READY_FD = 4;
const BOOTSTRAP_SECRET_BYTES = 32;
const MAX_READY_SIGNAL_CHARS = 4_096;
/** The server's lifeline exits it this long after stdin closes, so this is enough for a clean stop. */
const STOP_GRACE = Duration.seconds(5);
const KILL_WAIT = Duration.seconds(1);
/**
 * How long quit may wait for the server: the grace, the kill, and a little slack. A process that
 * survives SIGKILL (stuck in the kernel) is left behind rather than hanging quit.
 */
export const BACKEND_QUIT_STOP_TIMEOUT = Duration.sum(
  Duration.sum(STOP_GRACE, KILL_WAIT),
  Duration.seconds(1),
);
// Output a crashed run wrote just before it exited is the most useful part of an error dialog.
const OUTPUT_DRAIN_TIMEOUT = Duration.seconds(5);
// The server's migration log lines are short; its last few count.
const MIGRATION_OUTPUT_CHARS = 4_000;

export class DesktopBackendHomeInUseError extends Schema.TaggedError<DesktopBackendHomeInUseError>()(
  "DesktopBackendHomeInUseError",
  {},
) {
  override get message(): string {
    return "Another server holds the home.";
  }
}

export class DesktopBackendSupervisorError extends Schema.TaggedError<DesktopBackendSupervisorError>()(
  "DesktopBackendSupervisorError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The supervisor stopped unexpectedly.";
  }
}

export type DesktopBackendFatalError =
  | DesktopBackendReadySignalError
  | DesktopBackendHomeInUseError
  | DesktopBackendSupervisorError;

export interface BackendStartupFailure {
  /** The last run signalled ready before it exited: the server starts, then stops. */
  readonly afterStart: boolean;
  readonly reason: string;
  /** Tail of the server's stdout and stderr. */
  readonly output: string;
}

export interface DesktopBackendStartInput {
  readonly port: number;
  /** A run signalled readiness. */
  readonly onReady: Effect.Effect<void>;
  /** The run that signalled readiness ended, by exiting or by a stop. */
  readonly onExit: Effect.Effect<void>;
  readonly onFatal: (error: DesktopBackendFatalError) => Effect.Effect<void>;
  /**
   * After repeated failures in a row, before or after ready, or once a run is not ready within its
   * budget; restarts go on until a stop, and a slow run keeps running.
   */
  readonly onStartupFailure: (failure: BackendStartupFailure) => Effect.Effect<void>;
  /** The step of the database upgrade a starting run is in, from its output; null when none. */
  readonly onMigrationProgress: (progress: DatabaseMigrationProgress | null) => Effect.Effect<void>;
}

export class DesktopBackendManager extends Context.Service<
  DesktopBackendManager,
  {
    /** Starts supervising; a second call while it runs does nothing. */
    readonly start: (input: DesktopBackendStartInput) => Effect.Effect<void>;
    /** Asks the server to stop by closing its stdin, then kills it after a grace period. */
    readonly stop: Effect.Effect<void>;
    /**
     * The admin token the ready run accepts now, derived from that run's secret for the current
     * time window; none between runs. Derive it when signing in; an earlier one expires.
     */
    readonly currentBootstrapToken: Effect.Effect<Option.Option<Redacted.Redacted<string>>>;
  }
>()("@toolspell/desktop/backend/DesktopBackendManager") {}

const { logInfo, logWarning, logError } =
  DesktopObservability.makeComponentLogger("desktop-backend");

type RunOutcome =
  | {
      readonly _tag: "Exited";
      readonly code: Option.Option<number>;
      readonly reason: string;
      readonly answeredForMs: number | undefined;
    }
  | { readonly _tag: "Fatal"; readonly error: DesktopBackendFatalError };

const encodeBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));

/** The first line on a stream, or none when it ends or grows too long without one. */
const readFirstLine = <E>(bytes: Stream.Stream<Uint8Array, E>) =>
  bytes.pipe(
    Stream.decodeText(),
    Stream.scan(
      () => "",
      (text: string, chunk: string) => text + chunk,
    ),
    Stream.takeUntil((text) => text.includes("\n") || text.length > MAX_READY_SIGNAL_CHARS),
    Stream.runLast,
    Effect.map(
      Option.flatMap((text) => {
        const end = text.indexOf("\n");
        return end === -1 ? Option.none() : Option.some(text.slice(0, end));
      }),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** Effect's Node spawner reports an exit by signal only through its error message. */
const describeExit = (exit: Exit.Exit<ChildProcessSpawner.ExitCode, unknown>) => {
  if (Exit.isSuccess(exit)) {
    return { code: Option.some<number>(exit.value), reason: `code ${exit.value}` };
  }
  const error = Cause.squash(exit.cause);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const message = cause instanceof Error ? cause.message : String(cause);
  const signal = /receipt of signal: '(SIG[A-Z0-9]+)'/.exec(message)?.[1];
  return { code: Option.none<number>(), reason: signal ?? message };
};

/** Closes stdin, which the server takes as the request to stop, then kills it after a grace. */
const stopProcess = Effect.fn("DesktopBackendManager.stopProcess")(function* (
  handle: ChildProcessSpawner.ChildProcessHandle,
) {
  if (!(yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false)))) return;
  yield* logInfo("Stopping the server.", { pid: handle.pid });
  const stopped = yield* Stream.run(Stream.empty, handle.stdin).pipe(
    Effect.ignore,
    Effect.andThen(Effect.exit(handle.exitCode)),
    Effect.timeoutOption(STOP_GRACE),
  );
  if (Option.isSome(stopped)) return;
  yield* logWarning("The server did not stop in time; killing it.", {
    graceMs: Duration.toMillis(STOP_GRACE),
  });
  // Its process group, or its tree on Windows, so whatever the server started goes too.
  yield* handle
    .kill({ killSignal: "SIGKILL" })
    .pipe(Effect.ignore, Effect.timeoutOption(KILL_WAIT));
});

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const output = yield* DesktopObservability.DesktopBackendOutputLog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const mac = yield* Mac.Mac;
  const execPath = yield* HostProcess.ExecutablePath;
  const hostEnv = yield* HostProcess.Environment;
  const supervisor = yield* Ref.make(Option.none<Fiber.Fiber<void>>());
  const deriveToken = (secret: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => currentDesktopBootstrapToken(secret, now)),
      Effect.provideService(Mac.Mac, mac),
      Effect.map(Redacted.make),
    );
  // One per run, kept only in memory: a token that reaches whatever took the port after its run
  // exited opens no later run.
  const readySecret = yield* Ref.make(Option.none<string>());
  const currentBootstrapToken = Ref.get(readySecret).pipe(
    Effect.flatMap((secret) => Effect.transposeOption(Option.map(secret, deriveToken))),
    Effect.withSpan("DesktopBackendManager.currentBootstrapToken"),
  );

  const drainOutput = (
    name: "stdout" | "stderr",
    stream: Stream.Stream<Uint8Array, unknown>,
    onChunk: (name: "stdout" | "stderr", chunk: Uint8Array) => Effect.Effect<void>,
  ) =>
    stream.pipe(
      Stream.runForEach((chunk) =>
        onChunk(name, chunk).pipe(Effect.andThen(output.write(name, chunk))),
      ),
      Effect.catchCause((cause) =>
        logWarning("Could not read the server's output.", {
          stream: name,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  /** One server process, from spawn to exit; closing its scope stops it. */
  const runOnce = Effect.fn("DesktopBackendManager.run")(function* (
    input: DesktopBackendStartInput,
  ) {
    const bootstrapSecret = Hex.encode(yield* random.randomBytes(BOOTSTRAP_SECRET_BYTES));
    const bootstrap: DesktopBackendBootstrapValue = {
      mode: "desktop",
      port: input.port,
      host: LOOPBACK,
      home: environment.serverHome,
      // In development a browser uses Vite, which the window's scheme forwards to.
      ...Option.match(environment.devWebOrigin, {
        onNone: () => ({}),
        onSome: (webOrigin) => ({ webOrigin }),
      }),
      bootstrapToken: Redacted.value(yield* deriveToken(bootstrapSecret)),
      bootstrapSecret,
      readyFd: READY_FD,
      // stdin stays open as a lifeline: if this app dies, the server sees it close and exits.
      exitWithStdin: true,
    };
    const json = yield* encodeBootstrap(bootstrap).pipe(Effect.orDie);
    const command = ChildProcess.make(
      execPath,
      [environment.serverEntryPath, "--bootstrap-fd", String(BOOTSTRAP_FD)],
      {
        env: {
          ...hostEnv,
          ELECTRON_RUN_AS_NODE: "1",
          // The bootstrap decides these; a grandchild must not read the shell's values instead.
          TOOLSPELL_HOME: undefined,
          TOOLSPELL_HOST: undefined,
          TOOLSPELL_PORT: undefined,
          TOOLSPELL_WEB_URL: undefined,
        },
        extendEnv: false,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        // The bootstrap goes over a pipe: unlike an env var, a pipe is not inherited by every
        // child process or visible in process listings. The ready fd carries the signal back.
        additionalFds: {
          [`fd${BOOTSTRAP_FD}`]: {
            type: "input",
            stream: Stream.encodeText(Stream.make(`${json}\n`)),
          },
          [`fd${READY_FD}`]: { type: "output" },
        },
        // Its own process group, so a forced stop also reaches whatever the server started.
        detached: environment.platform !== "win32",
        windowsHide: true,
        forceKillAfter: KILL_WAIT,
      },
    );

    // Closed last, so the output of a stopping server still reaches the log.
    const outputScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(outputScope, exit));
    const spawned = yield* Effect.acquireRelease(spawner.spawn(command), stopProcess).pipe(
      Effect.result,
    );
    if (spawned._tag === "Failure") {
      yield* logWarning("The server process failed to start.", { cause: spawned.failure });
      return {
        _tag: "Exited",
        code: Option.none(),
        reason: spawned.failure.message,
        answeredForMs: undefined,
      } satisfies RunOutcome;
    }
    const handle = spawned.success;
    yield* logInfo("Starting the server.", { port: input.port, pid: handle.pid });

    // Until the run is ready, its output says whether it upgrades its database, and how far.
    const migrating = yield* SubscriptionRef.make(false);
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    let migrationTail = "";
    let progress: DatabaseMigrationProgress | null = null;
    let ready = false;
    const reportProgress = (next: DatabaseMigrationProgress | null) =>
      Effect.suspend(() => {
        if (next?.current === progress?.current && next?.total === progress?.total) {
          return Effect.void;
        }
        progress = next;
        return input.onMigrationProgress(next);
      });
    yield* Effect.addFinalizer(() => reportProgress(null));
    const watchMigration = (name: "stdout" | "stderr", chunk: Uint8Array) =>
      Effect.suspend(() => {
        if (ready) return Effect.void;
        migrationTail = (migrationTail + decoders[name].decode(chunk, { stream: true })).slice(
          -MIGRATION_OUTPUT_CHARS,
        );
        return reportProgress(databaseMigrationProgress(migrationTail, progress)).pipe(
          Effect.andThen(
            SubscriptionRef.set(migrating, isRunningDatabaseMigrations(migrationTail)),
          ),
        );
      });
    const drains = yield* Effect.all([
      drainOutput("stdout", handle.stdout, watchMigration).pipe(Effect.forkIn(outputScope)),
      drainOutput("stderr", handle.stderr, watchMigration).pipe(Effect.forkIn(outputScope)),
    ]);
    // A large database can migrate for longer than the budget; each budget waits for it to end.
    const readyBudget = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(READY_TIMEOUT);
        if (!(yield* SubscriptionRef.get(migrating))) return;
        yield* logInfo("The server is still upgrading its database; waiting.");
        yield* SubscriptionRef.changes(migrating).pipe(
          Stream.filter((running) => !running),
          Stream.runHead,
        );
      }
    });
    const exited = yield* Effect.exit(handle.exitCode).pipe(
      Effect.map(describeExit),
      Effect.forkScoped,
    );
    // A run that exits on its own may leave a grandchild holding its output open.
    const drainOutputs = Effect.forEach(drains, (drain) => Fiber.await(drain), {
      discard: true,
    }).pipe(Effect.timeoutOption(OUTPUT_DRAIN_TIMEOUT));

    // A slow run is reported, not killed: its signal or its exit still settles it.
    const slowStart = yield* readyBudget.pipe(
      Effect.andThen(
        logWarning("The server was not ready in time; still waiting.", {
          timeoutMs: Duration.toMillis(READY_TIMEOUT),
          serverLog: output.path,
        }),
      ),
      Effect.andThen(output.tail),
      Effect.flatMap((tail) =>
        input.onStartupFailure({
          afterStart: false,
          reason: "The server started but did not become ready in time.",
          output: tail,
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    // Ready only on the run's own signal; an answer on the port could be another process.
    const origin = `http://${LOOPBACK}:${input.port}`;
    const signal = yield* readFirstLine(handle.getOutputFd(READY_FD)).pipe(
      // A pipe that ends without a line means the run is exiting; its exit settles the race.
      Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })),
      Effect.map((line) => checkReadySignal(line, origin)),
      Effect.raceFirst(Fiber.await(exited).pipe(Effect.as(undefined))),
    );
    yield* Fiber.interrupt(slowStart);
    if (signal === undefined) {
      const exit = yield* Fiber.join(exited);
      yield* drainOutputs;
      return { _tag: "Exited", ...exit, answeredForMs: undefined } satisfies RunOutcome;
    }
    if (!signal.ok) return { _tag: "Fatal", error: signal.error } satisfies RunOutcome;

    const readyAt = yield* Clock.currentTimeMillis;
    ready = true;
    yield* reportProgress(null);
    yield* logInfo("The server signalled ready.", { origin });
    // At the exit or before a stop, so nothing signs in to a run that is going away.
    const notReady = yield* Effect.cached(
      Ref.set(readySecret, Option.none()).pipe(Effect.andThen(input.onExit)),
    );
    yield* Effect.addFinalizer(() => notReady);
    yield* Ref.set(readySecret, Option.some(bootstrapSecret));
    // The exit must not wait for the app's ready work, which can take long.
    const readying = yield* Effect.forkScoped(input.onReady);
    const exit = yield* Fiber.join(exited);
    const answeredForMs = (yield* Clock.currentTimeMillis) - readyAt;
    yield* Fiber.interrupt(readying);
    yield* notReady;
    yield* drainOutputs;
    return { _tag: "Exited", ...exit, answeredForMs } satisfies RunOutcome;
  }, Effect.scoped);

  const supervise = Effect.fn("DesktopBackendManager.supervise")(function* (
    input: DesktopBackendStartInput,
  ) {
    let failures = 0;
    while (true) {
      const outcome = yield* runOnce(input);
      if (outcome._tag === "Fatal") return yield* input.onFatal(outcome.error);
      const decision = decideRestart(failures, {
        code: Option.getOrNull(outcome.code),
        answeredForMs: outcome.answeredForMs,
      });
      if (decision.kind === "home-in-use") {
        yield* logWarning("Another server holds the home; not restarting.");
        return yield* input.onFatal(new DesktopBackendHomeInUseError());
      }
      failures = decision.failures;
      yield* logWarning("The server exited; restarting.", {
        exit: outcome.reason,
        delayMs: decision.delayMs,
      });
      if (decision.reportFailure) {
        const afterStart = outcome.answeredForMs !== undefined;
        yield* input.onStartupFailure({
          afterStart,
          reason: afterStart
            ? `The server stopped after starting (${outcome.reason}).`
            : `The server could not start (${outcome.reason}).`,
          output: yield* output.tail,
        });
      }
      yield* Effect.sleep(Duration.millis(decision.delayMs));
    }
  });

  const stop = Effect.gen(function* () {
    const running = yield* Ref.getAndSet(supervisor, Option.none());
    // Interrupting the supervisor closes the current run's scope, which stops the process.
    if (Option.isNone(running)) return;
    const stopped = yield* Fiber.interrupt(running.value).pipe(
      Effect.timeoutOption(BACKEND_QUIT_STOP_TIMEOUT),
    );
    if (Option.isNone(stopped)) {
      yield* logWarning("The server outlived its stop; leaving it behind.", {
        timeoutMs: Duration.toMillis(BACKEND_QUIT_STOP_TIMEOUT),
      });
    }
  }).pipe(Effect.withSpan("DesktopBackendManager.stop"));

  yield* Effect.addFinalizer(() => stop);

  return DesktopBackendManager.of({
    start: Effect.fn("DesktopBackendManager.start")(function* (input) {
      if (Option.isSome(yield* Ref.get(supervisor))) return;
      // Detached, so only `stop` ends it, within its budget; forked from the caller, so the run
      // keeps its log annotations. Fork and record are one step, so `stop` always finds it.
      yield* Effect.uninterruptibleMask((restore) =>
        restore(supervise(input)).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : logError("The supervisor failed.", { cause: Cause.pretty(cause) }).pipe(
                  Effect.andThen(
                    input.onFatal(
                      new DesktopBackendSupervisorError({ cause: Cause.squash(cause) }),
                    ),
                  ),
                ),
          ),
          Effect.forkDetach,
          Effect.flatMap((fiber) => Ref.set(supervisor, Option.some(fiber))),
        ),
      );
    }),
    stop,
    currentBootstrapToken,
  });
});

export const layer = Layer.effect(DesktopBackendManager, make);
