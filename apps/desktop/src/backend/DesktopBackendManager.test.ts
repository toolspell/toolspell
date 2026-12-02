// Adapted from T3 Code (MIT): apps/desktop/src/backend/DesktopBackendManager.test.ts.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DatabaseMigrationProgress } from "@toolspell/contracts";
import { SERVER_EXIT_CODE_HOME_IN_USE } from "@toolspell/contracts/desktop";
import { DesktopBackendBootstrap } from "@toolspell/contracts/desktopBootstrap";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  isValidDesktopBootstrapToken,
} from "@toolspell/shared/desktopBootstrapToken";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@toolspell/shared/databaseMigrationLog";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";

const PORT = 3884;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const decodeBootstrap = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const encoder = new TextEncoder();

/** One spawned server the test drives: its ready pipe, its exit, and what the app did to it. */
interface FakeServer {
  readonly command: ChildProcess.StandardCommand;
  readonly bootstrap: string;
  readonly signal: (text: string) => Effect.Effect<void>;
  /** Writes to its stdout. */
  readonly print: (text: string) => Effect.Effect<void>;
  readonly exit: (code: number) => Effect.Effect<void>;
  readonly stdinClosed: Deferred.Deferred<void>;
  readonly killedWith: Deferred.Deferred<string>;
  /** The spawner's cleanup for it finished. */
  readonly released: Deferred.Deferred<void>;
}

const signalExit = (signal: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method: "exitCode",
    cause: new Error(`Process interrupted due to receipt of signal: '${signal}'`),
  });

interface SpawnerOptions {
  /** The process keeps running when stdin closes. */
  readonly ignoreStdin?: boolean;
  /** Not even SIGKILL ends it, and the spawner's own cleanup waits for its exit forever. */
  readonly unkillable?: boolean;
  /** The spawner itself has a bug. */
  readonly dies?: boolean;
  /** dev:desktop's Vite, which the app names to its server. */
  readonly devWebOrigin?: string;
}

/** A spawner whose processes exit when stdin closes, unless the options say otherwise. */
const makeSpawner = (spawned: Queue.Queue<FakeServer>, options: SpawnerOptions = {}) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("piped command");
      if (options.dies) return yield* Effect.die(new Error("spawner bug"));
      const exited = yield* Deferred.make<
        ChildProcessSpawner.ExitCode,
        PlatformError.PlatformError
      >();
      const ready = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      yield* Queue.offer(stdout, encoder.encode("listening\n"));
      const stdinClosed = yield* Deferred.make<void>();
      const killedWith = yield* Deferred.make<string>();
      const released = yield* Deferred.make<void>();
      const bootstrapInput = command.options.additionalFds?.fd3;
      const bootstrap =
        bootstrapInput?.type === "input" && bootstrapInput.stream !== undefined
          ? yield* Stream.mkString(Stream.decodeText(bootstrapInput.stream)).pipe(Effect.orDie)
          : "";
      const exit = (code: number) =>
        Queue.end(ready).pipe(
          Effect.andThen(Queue.end(stdout)),
          Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(code))),
          Effect.asVoid,
        );
      const handle = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(4242),
        exitCode: Deferred.await(exited),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: (killOptions) =>
          Deferred.succeed(killedWith, killOptions?.killSignal ?? "SIGTERM").pipe(
            Effect.andThen(
              options.unkillable
                ? Effect.never
                : Effect.andThen(Queue.end(ready), Queue.end(stdout)),
            ),
            Effect.andThen(Deferred.fail(exited, signalExit(killOptions?.killSignal ?? "SIGTERM"))),
            Effect.asVoid,
          ),
        stdin: Sink.drain.pipe(
          Sink.mapEffect(() =>
            Deferred.succeed(stdinClosed, undefined).pipe(
              Effect.andThen(options.ignoreStdin || options.unkillable ? Effect.void : exit(0)),
            ),
          ),
        ),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(ready) : Stream.empty),
        unref: Effect.succeed(Effect.void),
      });
      if (options.unkillable) {
        yield* Effect.addFinalizer(() =>
          Deferred.await(exited).pipe(
            Effect.ignore,
            Effect.andThen(Deferred.succeed(released, undefined)),
          ),
        );
      }
      yield* Queue.offer(spawned, {
        command,
        bootstrap,
        signal: (text) => Queue.offer(ready, encoder.encode(text)).pipe(Effect.asVoid),
        print: (text) => Queue.offer(stdout, encoder.encode(text)).pipe(Effect.asVoid),
        exit,
        stdinClosed,
        killedWith,
        released,
      });
      return handle;
    }),
  );

interface Recorded {
  readonly spawned: Queue.Queue<FakeServer>;
  readonly ready: Queue.Queue<void>;
  readonly exits: Queue.Queue<void>;
  readonly fatal: Deferred.Deferred<DesktopBackendManager.DesktopBackendFatalError>;
  readonly failures: Queue.Queue<DesktopBackendManager.BackendStartupFailure>;
  readonly progress: Queue.Queue<DatabaseMigrationProgress | null>;
  readonly output: Array<string>;
}

/** Runs `body` against a manager started on a fake spawner. */
const withManager = <A, E>(
  body: (
    recorded: Recorded,
    manager: DesktopBackendManager.DesktopBackendManager["Service"],
  ) => Effect.Effect<A, E>,
  options: SpawnerOptions & {
    /** The app's ready work never finishes, like a window waiting for dev:desktop's Vite. */
    readonly readyHangs?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const recorded: Recorded = {
      spawned: yield* Queue.unbounded<FakeServer>(),
      ready: yield* Queue.unbounded<void>(),
      exits: yield* Queue.unbounded<void>(),
      fatal: yield* Deferred.make<DesktopBackendManager.DesktopBackendFatalError>(),
      failures: yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>(),
      progress: yield* Queue.unbounded<DatabaseMigrationProgress | null>(),
      output: [],
    };
    const decoder = new TextDecoder();
    const layer = DesktopBackendManager.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          DesktopEnvironment.layerTest({
            serverHome: "/data/toolspell",
            devWebOrigin: Option.fromUndefinedOr(options.devWebOrigin),
          }),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            makeSpawner(recorded.spawned, options),
          ),
          Layer.succeed(DesktopObservability.DesktopBackendOutputLog, {
            path: "/logs/server.log",
            write: (stream, chunk) =>
              Effect.sync(() => recorded.output.push(`${stream}: ${decoder.decode(chunk)}`)),
            tail: Effect.succeed("listen EADDRINUSE"),
          }),
          // Node's synchronous crypto keeps each run's start on the test clock.
          NodeCrypto.layer,
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );
    return yield* Effect.gen(function* () {
      const manager = yield* DesktopBackendManager.DesktopBackendManager;
      yield* manager.start({
        port: PORT,
        onReady: Queue.offer(recorded.ready, undefined).pipe(
          Effect.andThen(options.readyHangs ? Effect.never : Effect.void),
        ),
        onExit: Queue.offer(recorded.exits, undefined).pipe(Effect.asVoid),
        onFatal: (error) => Deferred.succeed(recorded.fatal, error).pipe(Effect.asVoid),
        onStartupFailure: (failure) => Queue.offer(recorded.failures, failure).pipe(Effect.asVoid),
        onMigrationProgress: (progress) =>
          Queue.offer(recorded.progress, progress).pipe(Effect.asVoid),
      });
      return yield* body(recorded, manager);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provideService(HostProcess.ExecutablePath, "/electron"),
    Effect.provideService(HostProcess.Environment, {
      PATH: "/bin",
      TOOLSPELL_PORT: "9999",
      TOOLSPELL_HOME: "/elsewhere",
    }),
    Effect.provide(Logger.layer([], { mergeWithExisting: false })),
  );

const noSpawnAfter = (recorded: Recorded, duration: Duration.Input) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(duration);
    assert.strictEqual(yield* Queue.size(recorded.spawned), 0);
  });

describe("DesktopBackendManager", () => {
  it.effect("hands over the bootstrap on fd 3 and reports ready", () =>
    withManager((recorded, manager) =>
      Effect.gen(function* () {
        const server = yield* Queue.take(recorded.spawned);
        const bootstrap = yield* decodeBootstrap(server.bootstrap.trim());
        assert.deepStrictEqual(
          { ...bootstrap, bootstrapToken: "", bootstrapSecret: "" },
          {
            mode: "desktop",
            port: PORT,
            host: "127.0.0.1",
            home: "/data/toolspell",
            bootstrapToken: "",
            bootstrapSecret: "",
            readyFd: 4,
            exitWithStdin: true,
          },
        );
        assert.match(bootstrap.bootstrapToken, /^tspell_pair_[0-9a-f]{64}$/); // naming-allow: the secret token prefix in docs/internals/naming.md
        assert.match(bootstrap.bootstrapSecret ?? "", /^[0-9a-f]{64}$/);
        assert.strictEqual(server.command.command, "/electron");
        assert.deepStrictEqual(server.command.args, [
          "/toolspell/apps/server/src/bin.ts",
          "--bootstrap-fd",
          "3",
        ]);
        // Launch settings travel in the bootstrap only.
        assert.deepStrictEqual(server.command.options.env, {
          PATH: "/bin",
          ELECTRON_RUN_AS_NODE: "1",
          TOOLSPELL_HOME: undefined,
          TOOLSPELL_HOST: undefined,
          TOOLSPELL_PORT: undefined,
          TOOLSPELL_WEB_URL: undefined,
        });
        assert.isTrue(server.command.options.detached);
        assert.isTrue(server.command.options.windowsHide);

        yield* server.signal(`{"origin":"${ORIGIN}"`);
        yield* server.signal("}\nlater");
        yield* Queue.take(recorded.ready);
        assert.deepStrictEqual(recorded.output, ["stdout: listening\n"]);

        yield* manager.stop;
        assert.isTrue(yield* Deferred.isDone(server.stdinClosed));
        assert.isFalse(yield* Deferred.isDone(server.killedWith));
        assert.strictEqual(yield* Queue.size(recorded.exits), 1);
        assert.strictEqual(yield* Queue.size(recorded.spawned), 0);
      }),
    ),
  );

  it.effect("names dev Vite to its server as the origin a browser opens", () =>
    withManager(
      (recorded) =>
        Effect.gen(function* () {
          const server = yield* Queue.take(recorded.spawned);
          const bootstrap = yield* decodeBootstrap(server.bootstrap.trim());
          assert.strictEqual(bootstrap.webOrigin, "http://127.0.0.1:5733");
        }),
      { devWebOrigin: "http://127.0.0.1:5733" },
    ),
  );

  it.effect(
    "derives the token it signs in with from the ready run's secret, for the time now",
    () =>
      withManager((recorded, manager) =>
        Effect.gen(function* () {
          const server = yield* Queue.take(recorded.spawned);
          const { bootstrapSecret = "", bootstrapToken } = yield* decodeBootstrap(
            server.bootstrap.trim(),
          );
          const accepts = (token: string) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              isValidDesktopBootstrapToken(bootstrapSecret, token, now),
            ).pipe(Effect.provide(NodeCrypto.layer));
          const current = manager.currentBootstrapToken.pipe(
            Effect.map(Option.map(Redacted.value)),
          );
          assert.isTrue(Option.isNone(yield* current));
          yield* server.signal(`{"origin":"${ORIGIN}"}\n`);
          yield* Queue.take(recorded.ready);
          assert.deepStrictEqual(yield* current, Option.some(bootstrapToken));
          assert.isTrue(yield* accepts(bootstrapToken));

          // A window later the run's first token still works, and the current one is new.
          yield* TestClock.adjust(Duration.millis(DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS));
          const later = Option.getOrThrow(yield* current);
          assert.notStrictEqual(later, bootstrapToken);
          assert.isTrue(yield* accepts(later));
          // Two windows later only the current one does.
          yield* TestClock.adjust(Duration.millis(DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS));
          assert.isFalse(yield* accepts(bootstrapToken));
          assert.isTrue(yield* accepts(Option.getOrThrow(yield* current)));

          yield* server.exit(1);
          yield* Queue.take(recorded.exits);
          assert.isTrue(Option.isNone(yield* current));
        }),
      ),
  );

  it.effect.each([
    { name: "a malformed", line: "ready\n", reported: Option.none<string>() },
    {
      name: "another origin's",
      line: '{"origin":"http://127.0.0.1:3885"}\n',
      reported: Option.some("http://127.0.0.1:3885"),
    },
    { name: "an endless", line: "x".repeat(5_000), reported: undefined },
  ])("stops a run with $name ready signal", ({ line, reported }) =>
    withManager((recorded) =>
      Effect.gen(function* () {
        const server = yield* Queue.take(recorded.spawned);
        yield* server.signal(line);
        if (reported === undefined) {
          // Too long to be a signal: the wait goes on until the run exits.
          yield* server.exit(1);
          yield* TestClock.adjust(Duration.millis(500));
          assert.isTrue(Option.isSome(yield* Queue.poll(recorded.spawned)));
          return;
        }
        const error = yield* Deferred.await(recorded.fatal);
        assert.strictEqual(error._tag, "DesktopBackendReadySignalError");
        if (error._tag === "DesktopBackendReadySignalError") {
          assert.deepStrictEqual(error.reportedOrigin, reported);
        }
        assert.isTrue(yield* Deferred.isDone(server.stdinClosed));
        assert.strictEqual(yield* Queue.size(recorded.ready), 0);
      }),
    ),
  );

  it.effect.each([
    { name: "connects once it signals", late: "signal" },
    { name: "restarts it once it exits", late: "exit" },
  ] as const)("reports a run not ready within three minutes, keeps it, and $name", ({ late }) =>
    withManager((recorded) =>
      Effect.gen(function* () {
        const server = yield* Queue.take(recorded.spawned);
        yield* TestClock.adjust(Duration.minutes(3).pipe(Duration.subtract(Duration.millis(1))));
        assert.strictEqual(yield* Queue.size(recorded.failures), 0);
        yield* TestClock.adjust(Duration.millis(1));
        const slow = {
          afterStart: false,
          reason: "The server started but did not become ready in time.",
          output: "listen EADDRINUSE",
        };
        assert.deepStrictEqual(yield* Queue.take(recorded.failures), slow);
        assert.isFalse(yield* Deferred.isDone(server.stdinClosed));
        // Like T3 Code, each further budget reports again; the recovery window keeps the first.
        yield* noSpawnAfter(recorded, Duration.minutes(3));
        assert.deepStrictEqual(yield* Queue.take(recorded.failures), slow);
        if (late === "signal") {
          yield* server.signal(`{"origin":"${ORIGIN}"}\n`);
          yield* Queue.take(recorded.ready);
        } else {
          yield* server.exit(1);
          yield* TestClock.adjust(Duration.millis(500));
          yield* Queue.take(recorded.spawned);
        }
        assert.strictEqual(yield* Queue.size(recorded.failures), 0);
        assert.isFalse(yield* Deferred.isDone(recorded.fatal));
      }),
    ),
  );

  it.effect("waits past the budget while the server upgrades its database, with its steps", () =>
    withManager((recorded) =>
      Effect.gen(function* () {
        const server = yield* Queue.take(recorded.spawned);
        yield* server.print(
          `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 2)\n`,
        );
        assert.deepStrictEqual(yield* Queue.take(recorded.progress), { current: 1, total: 2 });
        yield* TestClock.adjust(Duration.minutes(3));
        assert.strictEqual(yield* Queue.size(recorded.failures), 0);
        yield* server.print(`${DATABASE_MIGRATION_PROGRESS_MESSAGE} (2 of 2)\n`);
        assert.deepStrictEqual(yield* Queue.take(recorded.progress), { current: 2, total: 2 });
        yield* server.print(`${DATABASE_MIGRATIONS_FINISHED_MESSAGE}\n`);
        assert.isNull(yield* Queue.take(recorded.progress));
        // The upgrade's end starts a fresh budget for the rest of startup.
        yield* TestClock.adjust(Duration.minutes(2));
        yield* server.signal(`${JSON.stringify({ origin: ORIGIN })}\n`);
        yield* Queue.take(recorded.ready);
        assert.strictEqual(yield* Queue.size(recorded.failures), 0);
      }),
    ),
  );

  it.effect(
    "restarts a run that exits before ready, backing off and reporting from the third",
    () =>
      withManager((recorded) =>
        Effect.gen(function* () {
          for (const [failures, delayMs] of [
            [1, 500],
            [2, 1_000],
            [3, 2_000],
            [4, 4_000],
          ] as const) {
            const server = yield* Queue.take(recorded.spawned);
            yield* server.exit(1);
            yield* noSpawnAfter(recorded, Duration.millis(delayMs - 1));
            assert.deepStrictEqual(
              yield* Queue.clear(recorded.failures),
              failures >= 3
                ? [
                    {
                      afterStart: false,
                      reason: "The server could not start (code 1).",
                      output: "listen EADDRINUSE",
                    },
                  ]
                : [],
            );
            yield* TestClock.adjust(Duration.millis(1));
          }
          assert.isTrue(Option.isSome(yield* Queue.poll(recorded.spawned)));
          assert.isFalse(yield* Deferred.isDone(recorded.fatal));
          assert.strictEqual(yield* Queue.size(recorded.exits), 0);
        }),
      ),
  );

  it.effect("reports a server that keeps stopping after it started as such", () =>
    withManager((recorded) =>
      Effect.gen(function* () {
        for (const delayMs of [500, 1_000, 2_000]) {
          const server = yield* Queue.take(recorded.spawned);
          yield* server.signal(`{"origin":"${ORIGIN}"}\n`);
          yield* Queue.take(recorded.ready);
          yield* server.exit(1);
          yield* Queue.take(recorded.exits);
          yield* TestClock.adjust(Duration.millis(delayMs));
        }
        assert.deepStrictEqual(yield* Queue.clear(recorded.failures), [
          {
            afterStart: true,
            reason: "The server stopped after starting (code 1).",
            output: "listen EADDRINUSE",
          },
        ]);
      }),
    ),
  );

  it.effect(
    "restarts a run that was ready, clears its token first, and gives the next a new secret",
    () =>
      withManager((recorded) =>
        Effect.gen(function* () {
          const first = yield* Queue.take(recorded.spawned);
          yield* first.signal(`{"origin":"${ORIGIN}"}\n`);
          yield* Queue.take(recorded.ready);
          yield* first.exit(1);
          yield* Queue.take(recorded.exits);
          yield* TestClock.adjust(Duration.millis(500));
          const second = yield* Queue.take(recorded.spawned);
          // A token sent to the port after the first run let it go opens no later run.
          assert.notStrictEqual(
            (yield* decodeBootstrap(second.bootstrap.trim())).bootstrapSecret,
            (yield* decodeBootstrap(first.bootstrap.trim())).bootstrapSecret,
          );
          assert.strictEqual(yield* Queue.size(recorded.exits), 0);
        }),
      ),
  );

  it.effect("handles an exit while the app is still busy with the run's readiness", () =>
    withManager(
      (recorded) =>
        Effect.gen(function* () {
          const first = yield* Queue.take(recorded.spawned);
          yield* first.signal(`{"origin":"${ORIGIN}"}\n`);
          yield* Queue.take(recorded.ready);
          yield* first.exit(1);
          yield* Queue.take(recorded.exits);
          yield* TestClock.adjust(Duration.millis(500));
          assert.isTrue(Option.isSome(yield* Queue.poll(recorded.spawned)));
        }),
      { readyHangs: true },
    ),
  );

  it.effect("reports a home another server holds and does not restart", () =>
    withManager((recorded) =>
      Effect.gen(function* () {
        yield* (yield* Queue.take(recorded.spawned)).exit(SERVER_EXIT_CODE_HOME_IN_USE);
        const error = yield* Deferred.await(recorded.fatal);
        assert.strictEqual(error._tag, "DesktopBackendHomeInUseError");
        yield* noSpawnAfter(recorded, Duration.minutes(1));
      }),
    ),
  );

  it.effect("kills a server that ignores the stop after the grace period", () =>
    withManager(
      (recorded, manager) =>
        Effect.gen(function* () {
          const server = yield* Queue.take(recorded.spawned);
          const stopping = yield* Effect.forkChild(manager.stop);
          yield* Deferred.await(server.stdinClosed);
          yield* TestClock.adjust(Duration.millis(4_999));
          assert.isFalse(yield* Deferred.isDone(server.killedWith));
          yield* TestClock.adjust(Duration.millis(1));
          assert.strictEqual(yield* Deferred.await(server.killedWith), "SIGKILL");
          yield* Fiber.join(stopping);
        }),
      { ignoreStdin: true },
    ),
  );

  it.effect("a quit during the restart delay starts no new run", () =>
    withManager((recorded, manager) =>
      Effect.gen(function* () {
        yield* (yield* Queue.take(recorded.spawned)).exit(1);
        yield* TestClock.adjust(Duration.millis(250));
        yield* manager.stop;
        yield* noSpawnAfter(recorded, Duration.minutes(1));
      }),
    ),
  );

  it.effect("returns from a stop within its budget when the server survives the kill", () =>
    withManager(
      (recorded, manager) =>
        Effect.gen(function* () {
          const server = yield* Queue.take(recorded.spawned);
          yield* Effect.gen(function* () {
            const stopping = yield* Effect.forkChild(manager.stop);
            yield* TestClock.adjust(Duration.millis(6_999));
            assert.strictEqual(yield* Deferred.await(server.killedWith), "SIGKILL");
            assert.isUndefined(stopping.pollUnsafe());
            yield* TestClock.adjust(Duration.millis(1));
            yield* Fiber.join(stopping);
          }).pipe(Effect.ensuring(server.exit(0)));
          // The run left behind still finishes its cleanup once the process does go.
          yield* Deferred.await(server.released);
        }),
      { unkillable: true },
    ),
  );

  it.effect("reports a supervisor that fails instead of leaving the app waiting", () =>
    withManager(
      (recorded) =>
        Effect.gen(function* () {
          const error = yield* Deferred.await(recorded.fatal);
          assert.strictEqual(error._tag, "DesktopBackendSupervisorError");
          assert.strictEqual(error.message, "The supervisor stopped unexpectedly.");
        }),
      { dies: true },
    ),
  );
});
