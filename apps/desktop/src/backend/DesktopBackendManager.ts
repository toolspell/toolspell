// Runs the bundled server, restarts it when it dies, and stops it on quit. Adapted from T3 Code
// (MIT): apps/desktop/src/backend/DesktopBackendManager.ts.
// @effect-diagnostics nodeBuiltinImport:off - the supervisor's run loop drives a Node child process with Promises, timers, and pipes.
// @effect-diagnostics globalTimers:off - the supervisor's run loop drives a Node child process with Promises, timers, and pipes.
// @effect-diagnostics globalDate:off - the supervisor's run loop drives a Node child process with Promises, timers, and pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeStream from "node:stream";

import { formatSecretToken, SECRET_TOKEN_BYTES } from "@toolspell/shared/secretToken";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import { LOOPBACK } from "./port.ts";
import { checkReadySignal, DesktopBackendReadySignalError, READY_TIMEOUT } from "./readiness.ts";
import { decideRestart } from "./restartPolicy.ts";

const READY_TIMEOUT_MS = Duration.toMillis(READY_TIMEOUT);
const MAX_SIGNAL_BYTES = 4_096;
const STOP_GRACE_MS = 5_000;
const KILL_WAIT_MS = 1_000;

export class DesktopBackendReadyTimeoutError extends Schema.TaggedError<DesktopBackendReadyTimeoutError>()(
  "DesktopBackendReadyTimeoutError",
  { timeoutMs: Schema.Number },
) {
  override get message(): string {
    return `It was not ready within ${this.timeoutMs / 60_000} minutes.`;
  }
}

export class DesktopBackendHomeInUseError extends Schema.TaggedError<DesktopBackendHomeInUseError>()(
  "DesktopBackendHomeInUseError",
  {},
) {
  override get message(): string {
    return "Quit the other Toolspell app or server, then open Toolspell again.";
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
  | DesktopBackendReadyTimeoutError
  | DesktopBackendReadySignalError
  | DesktopBackendHomeInUseError
  | DesktopBackendSupervisorError;

export interface DesktopBackendStartInput {
  readonly port: number;
  /** Each run that signals readiness gets a fresh one-time pairing token. */
  readonly onReady: (token: Redacted.Redacted<string>) => Effect.Effect<void>;
  readonly onExit: Effect.Effect<void>;
  readonly onFatal: (error: DesktopBackendFatalError) => Effect.Effect<void>;
  /** Asked after repeated failures, before the next restart; whether to keep trying. */
  readonly keepTrying: (failures: number) => Effect.Effect<boolean>;
}

export class DesktopBackendManager extends Context.Service<
  DesktopBackendManager,
  {
    readonly start: (input: DesktopBackendStartInput) => Effect.Effect<void>;
    /** Asks the server to stop by closing its stdin, then forces it after a grace period. */
    readonly stop: Effect.Effect<void>;
  }
>()("@toolspell/desktop/backend/DesktopBackendManager") {}

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-backend");

/** The first line on the server's ready pipe, or undefined when the pipe ends without one. */
export const readFirstLine = (stream: NodeStream.Readable) =>
  new Promise<string | undefined>((resolve) => {
    const decoder = new TextDecoder();
    let text = "";
    const finish = (line: string | undefined) => {
      stream.off("data", onData).off("end", onEnd).off("close", onEnd).off("error", onEnd);
      stream.destroy();
      resolve(line);
    };
    const onData = (chunk: Buffer) => {
      text += decoder.decode(chunk, { stream: true });
      const end = text.indexOf("\n");
      if (end !== -1) finish(text.slice(0, end));
      else if (text.length > MAX_SIGNAL_BYTES) finish(undefined);
    };
    const onEnd = () => finish(undefined);
    stream.on("data", onData).once("end", onEnd).once("close", onEnd).once("error", onEnd);
  });

const hasExited = (child: NodeChildProcess.ChildProcess) =>
  child.pid === undefined || child.exitCode !== null || child.signalCode !== null;

const settlesWithin = async (promise: Promise<unknown>, ms: number) => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

interface ServerRun {
  readonly child: NodeChildProcess.ChildProcess;
  readonly token: string;
  /** The first line on the run's ready pipe, which only this child holds. */
  readonly readyLine: Promise<string | undefined>;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: string | null }>;
}

interface SupervisorOptions {
  readonly port: number;
  readonly entryPath: string;
  readonly execPath: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  /** The run loop's bridge to Effect; each call runs detached. */
  readonly run: (effect: Effect.Effect<void>) => void;
  readonly ask: (effect: Effect.Effect<boolean>) => Promise<boolean>;
  readonly output: DesktopObservability.DesktopBackendOutputLog["Service"];
  readonly input: DesktopBackendStartInput;
}

/** Kills the server and everything it started, for a server that ignored the request to stop. */
const forceKill = (child: NodeChildProcess.ChildProcess, platform: NodeJS.Platform) => {
  if (child.pid === undefined) return;
  if (platform === "win32") {
    NodeChildProcess.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group already exited.
  }
};

class ServerSupervisor {
  readonly #options: SupervisorOptions;
  #run: ServerRun | undefined;
  #stopping = false;
  #failures = 0;
  #restartTimer: NodeJS.Timeout | undefined;

  constructor(options: SupervisorOptions) {
    this.#options = options;
  }

  start() {
    void this.#supervise().catch((cause: unknown) =>
      this.#options.run(this.#options.input.onFatal(new DesktopBackendSupervisorError({ cause }))),
    );
  }

  async stop() {
    this.#stopping = true;
    clearTimeout(this.#restartTimer);
    const run = this.#run;
    if (run === undefined || hasExited(run.child)) return;
    this.#note(logInfo("Stopping the server."));
    run.child.stdin?.end();
    if (await settlesWithin(run.exited, STOP_GRACE_MS)) return;
    this.#note(
      logWarning("The server did not stop in time; killing it.", { graceMs: STOP_GRACE_MS }),
    );
    forceKill(run.child, this.#options.platform);
    await settlesWithin(run.exited, KILL_WAIT_MS);
  }

  #note(effect: Effect.Effect<void>) {
    this.#options.run(effect);
  }

  async #supervise() {
    if (this.#stopping) return;
    const { input } = this.#options;
    const run = this.#spawn();
    this.#run = run;
    const result = await this.#awaitReady(run);
    if (this.#stopping) return;
    if (result === "timeout") {
      this.#options.run(
        input.onFatal(new DesktopBackendReadyTimeoutError({ timeoutMs: READY_TIMEOUT_MS })),
      );
      return;
    }
    if (result !== "stopped" && !result.ok) {
      this.#options.run(input.onFatal(result.error));
      return;
    }
    let readyAt: number | undefined;
    if (result !== "stopped") {
      readyAt = Date.now();
      this.#note(logInfo("The server signalled ready.", { origin: result.origin }));
      this.#options.run(input.onReady(Redacted.make(run.token)));
    }

    const { code, signal } = await run.exited;
    if (this.#stopping) return;
    this.#options.run(input.onExit);
    const answeredForMs = readyAt === undefined ? undefined : Date.now() - readyAt;
    const decision = decideRestart(this.#failures, { code, answeredForMs });
    if (decision.kind === "home-in-use") {
      this.#note(logWarning("Another server holds the home; not restarting."));
      this.#options.run(input.onFatal(new DesktopBackendHomeInUseError()));
      return;
    }
    this.#failures = decision.failures;
    this.#note(
      logWarning("The server exited; restarting.", {
        exit: signal ?? `code ${code}`,
        delayMs: decision.delayMs,
      }),
    );
    if (decision.askFirst) {
      if (!(await this.#options.ask(input.keepTrying(decision.failures))) || this.#stopping) return;
    }
    this.#restartTimer = setTimeout(() => this.start(), decision.delayMs);
  }

  /** Ready only on the run's own signal; an answer on the port could be another process. */
  async #awaitReady(run: ServerRun) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), READY_TIMEOUT_MS);
    });
    const origin = `http://${LOOPBACK}:${this.#options.port}`;
    // A pipe that ends without a line means the run is exiting; its exit settles the race.
    const signal = run.readyLine.then((line) =>
      line === undefined ? new Promise<never>(() => {}) : checkReadySignal(line, origin),
    );
    try {
      return await Promise.race([signal, run.exited.then(() => "stopped" as const), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  #spawn(): ServerRun {
    const { output, port } = this.#options;
    const token = formatSecretToken("pair", NodeCrypto.randomBytes(SECRET_TOKEN_BYTES));
    const child = NodeChildProcess.spawn(this.#options.execPath, [this.#options.entryPath], {
      env: {
        ...this.#options.env,
        ELECTRON_RUN_AS_NODE: "1",
        TOOLSPELL_HOST: LOOPBACK,
        TOOLSPELL_PORT: String(port),
        TOOLSPELL_BOOTSTRAP_FD: "3",
        TOOLSPELL_READY_FD: "4",
        TOOLSPELL_EXIT_WITH_STDIN: "1",
      },
      // stdin stays open as a lifeline: if this app dies, the server sees it close and exits.
      // fd 3 carries the token: unlike an env var, a pipe is not inherited by every child
      // process or visible in process listings. fd 4 carries the server's ready signal back.
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      // Its own process group, so a forced stop also reaches whatever the server started.
      detached: this.#options.platform !== "win32",
      windowsHide: true,
    });
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", (cause) => {
        this.#note(logWarning("The server process failed.", { cause }));
        if (child.pid === undefined) resolve({ code: null, signal: null });
      });
    });
    this.#note(logInfo("Starting the server.", { port, pid: child.pid }));
    // A pipe whose reader died raises EPIPE; the exit handling above already covers that.
    child.stdin?.on("error", () => {});
    for (const [stream, name] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      stream?.on("data", (chunk: Buffer) => this.#options.run(output.write(name, chunk)));
    }
    const bootstrapPipe = child.stdio[3];
    if (bootstrapPipe && "end" in bootstrapPipe) {
      bootstrapPipe.on("error", () => {});
      bootstrapPipe.end(token);
    }
    const readyPipe = child.stdio[4];
    const readyLine =
      readyPipe instanceof NodeStream.Readable
        ? readFirstLine(readyPipe)
        : Promise.resolve(undefined);
    return { child, token, readyLine, exited };
  }
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const output = yield* DesktopObservability.DesktopBackendOutputLog;
  const execPath = yield* HostProcess.ExecutablePath;
  const env = yield* HostProcess.Environment;
  let supervisor: ServerSupervisor | undefined;

  return DesktopBackendManager.of({
    start: Effect.fn("DesktopBackendManager.start")(function* (input) {
      // The caller's context carries the run's log annotations into every callback.
      const context = yield* Effect.context<never>();
      supervisor = new ServerSupervisor({
        port: input.port,
        entryPath: environment.serverEntryPath,
        execPath,
        platform: environment.platform,
        env: { ...env },
        run: (effect) => void Effect.runForkWith(context)(effect),
        ask: (effect) => Effect.runPromiseWith(context)(effect),
        output,
        input,
      });
      supervisor.start();
    }),
    stop: Effect.gen(function* () {
      const running = supervisor;
      if (running === undefined) return;
      yield* Effect.promise(() => running.stop());
    }).pipe(Effect.withSpan("DesktopBackendManager.stop")),
  });
});

export const layer = Layer.effect(DesktopBackendManager, make);
