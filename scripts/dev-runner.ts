// Ports derive from the checkout path, so worktrees do not collide; busy ports shift to the next
// free set. Dev state lives in the checkout, never in ~/.toolspell. The home lock, forced teardown,
// SIGHUP handling and memory limit are adapted from T3 Code's scripts/dev-runner.ts (MIT).
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePlatformPath from "@effect/platform-node/NodePath";
import { CONFIG_NAMES, isSecretName } from "@toolspell/shared/config";
import { homeStateDir } from "@toolspell/shared/runtimeState";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import {
  defaultDevMemoryLimitBytes,
  DevRunnerMemoryLimitError,
  enforceDevMemoryLimit,
} from "./lib/dev-memory-limit.ts";
import { acquireDevRunnerLock, DevRunnerStateDirInUseError } from "./lib/dev-runner-lock.ts";
import { devMemoryLimitGbEnv, devRunnerEnv } from "./lib/env.ts";
import { vpCommand } from "./lib/vp.ts";

const BASE_SERVER_PORT = 24100;
const BASE_WEB_PORT = 28100;
/** dev:desktop's Chrome DevTools Protocol endpoint, for agents driving the window. */
const BASE_CDP_PORT = 32100;
const MAX_OFFSET = 3000;

const MODES = {
  dev: ["--filter=toolspell", "--filter=@toolspell/web"],
  "dev:server": ["--filter=toolspell"],
  "dev:web": ["--filter=@toolspell/web"],
  "dev:desktop": ["--filter=@toolspell/web", "--filter=@toolspell/desktop"],
} as const;
type Mode = keyof typeof MODES;

const checkout = NodePath.dirname(import.meta.dirname);

export const offsetFor = (
  env: { readonly portOffset?: number | undefined; readonly devInstance?: string | undefined },
  checkoutPath: string,
): number => {
  if (env.portOffset !== undefined) return env.portOffset;
  const seed = env.devInstance ?? checkoutPath;
  const hash = NodeCrypto.createHash("sha256").update(seed).digest().readUInt32BE(0);
  return (hash % MAX_OFFSET) + 1;
};

export interface PortProbes {
  /** Resolves to the listen error's code, or `undefined` when the bind succeeded. */
  readonly listen: (port: number, host: string) => Promise<string | undefined>;
  readonly connect: (port: number, host: string) => Promise<boolean>;
}

const LOOPBACK = ["127.0.0.1", "::1"];
// A host without IPv6 (Docker, WSL2) cannot bind ::1 at all; that says nothing about the port.
const FAMILY_UNAVAILABLE = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);

const nodeProbes: PortProbes = {
  listen: (port, host) =>
    new Promise((resolve) => {
      const server = NodeNet.createServer();
      server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "UNKNOWN"));
      server.listen({ port, host }, () => server.close(() => resolve(undefined)));
    }),
  connect: (port, host) =>
    new Promise((resolve) => {
      const socket = NodeNet.createConnection({ port, host });
      const settle = (listening: boolean) => {
        socket.destroy();
        resolve(listening);
      };
      socket.setTimeout(250);
      socket.once("connect", () => settle(true));
      socket.once("error", () => settle(false));
      socket.once("timeout", () => settle(false));
    }),
};

/**
 * Adapted from T3 Code's packages/shared/src/Net.ts (MIT). macOS and Windows let 127.0.0.1 bind
 * beside a 0.0.0.0 listener, so a port only counts as free when nothing answers a connect either.
 */
export const isPortFree = async (port: number, probes: PortProbes = nodeProbes) => {
  const answered = await Promise.all(LOOPBACK.map((host) => probes.connect(port, host)));
  if (answered.some(Boolean)) return false;
  const errors = await Promise.all(LOOPBACK.map((host) => probes.listen(port, host)));
  return errors.every((code) => code === undefined || FAMILY_UNAVAILABLE.has(code));
};

export interface DevPorts {
  readonly serverPort: number;
  readonly webPort: number;
  readonly cdpPort: number;
}

/** dev:web cannot move: dev:server already advertises this port in its startup and pair links. */
export interface WebPortBusy {
  readonly busyWebPort: number;
}

/**
 * Shifts the offset past busy ports, probing only the ports the mode binds. The split modes agree
 * on the checkout's default web port instead: dev:server advertises it, and dev:web binds it or
 * fails. dev:web proxies to the checkout's running server, or to the default port it would start on.
 * Compare T3 Code's resolveModePortOffsets in scripts/dev-runner.ts.
 */
export const resolvePorts = async (
  mode: Mode,
  startOffset: number,
  isFree: (port: number) => Promise<boolean>,
  runningServerPort: number | undefined,
): Promise<DevPorts | WebPortBusy> => {
  if (mode === "dev:web") {
    const webPort = BASE_WEB_PORT + startOffset;
    if (!(await isFree(webPort))) return { busyWebPort: webPort };
    return {
      serverPort: runningServerPort ?? BASE_SERVER_PORT + startOffset,
      webPort,
      cdpPort: BASE_CDP_PORT + startOffset,
    };
  }
  const bound = {
    dev: [BASE_SERVER_PORT, BASE_WEB_PORT],
    "dev:server": [BASE_SERVER_PORT],
    "dev:desktop": [BASE_SERVER_PORT, BASE_WEB_PORT, BASE_CDP_PORT],
  }[mode];
  let offset = startOffset;
  const allFree = async () => {
    for (const base of bound) {
      if (!(await isFree(base + offset))) return false;
    }
    return true;
  };
  while (!(await allFree())) {
    offset += 1;
    if (offset > MAX_OFFSET * 2) throw new Error("No free set of dev ports found.");
  }
  return {
    serverPort: BASE_SERVER_PORT + offset,
    webPort: BASE_WEB_PORT + (mode === "dev:server" ? startOffset : offset),
    cdpPort: BASE_CDP_PORT + offset,
  };
};

/** The process listening on a port, where `lsof` exists; a hint only, so any failure is silent. */
const describeListener = (port: number) => {
  const result = NodeChildProcess.spawnSync(
    "lsof",
    ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"],
    { encoding: "utf8" },
  );
  const fields = new Map(
    (result.stdout ?? "").split("\n").map((line) => [line.slice(0, 1), line.slice(1)] as const),
  );
  const pid = fields.get("p");
  return pid ? ` by ${fields.get("c") ?? "a process"} (PID ${pid})` : "";
};

const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The port of the server that holds this home, from the file apps/server's RuntimeState writes. */
const runningServerPort = (homeDir: string) => {
  try {
    const record = JSON.parse(
      NodeFS.readFileSync(NodePath.join(homeDir, "userdata", "server-runtime.json"), "utf8"),
    ) as { readonly pid?: unknown; readonly origin?: unknown };
    if (typeof record.pid !== "number" || !isProcessAlive(record.pid)) return undefined;
    const port = Number(new URL(String(record.origin)).port);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
};

const USAGE = `Usage: dev-runner <${Object.keys(MODES).join("|")}> [--home-dir <dir>] [--host <host>] [--memory-limit-gb <n>] [--background|--foreground] [--audit-env] [--keep-secret-env]`;
const VALUE_FLAGS = new Set(["--home-dir", "--host", "--memory-limit-gb"]);
const DESKTOP_FLAGS = new Set(["--background", "--foreground"]);

/** Rejects anything unknown, so a typo or `--help` never starts servers by accident. */
export const parseArgs = (argv: ReadonlyArray<string>) => {
  const [mode, ...rest] = argv;
  if (!mode || !(mode in MODES)) throw new Error(USAGE);
  const flags = new Map<string, string>();
  let desktop: "background" | "foreground" | undefined;
  let auditEnv = false;
  let keepSecretEnv = false;
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index]!;
    if (name === "--audit-env") {
      auditEnv = true;
      continue;
    }
    if (name === "--keep-secret-env") {
      keepSecretEnv = true;
      continue;
    }
    if (DESKTOP_FLAGS.has(name)) {
      desktop = name === "--background" ? "background" : "foreground";
      continue;
    }
    const value = rest[index + 1];
    if (!VALUE_FLAGS.has(name) || value === undefined) throw new Error(USAGE);
    flags.set(name, value);
    index += 1;
  }
  const memoryLimitGb = flags.get("--memory-limit-gb");
  if (
    memoryLimitGb !== undefined &&
    !(/^\d+$/.test(memoryLimitGb) && Number.isSafeInteger(Number(memoryLimitGb)))
  ) {
    throw new Error(USAGE);
  }
  return {
    mode: mode as Mode,
    homeDir: flags.get("--home-dir"),
    host: flags.get("--host"),
    memoryLimitGb: memoryLimitGb === undefined ? undefined : Number(memoryLimitGb),
    desktop,
    auditEnv,
    keepSecretEnv,
  };
};

/** Secret-shaped names no Toolspell config declares, such as an agent's or a cloud CLI's token. */
export const undeclaredSecrets = (env: NodeJS.ProcessEnv) =>
  Object.keys(env)
    .filter((name) => isSecretName(name) && !CONFIG_NAMES.has(name))
    .sort();

/** A detached child's process group, as teardown sees it. */
export interface ProcessGroup {
  /** The leader has not exited, or another member of its group still runs. */
  readonly isAlive: () => boolean;
  readonly signal: (signal: NodeJS.Signals) => void;
}

export interface TeardownClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

const realClock: TeardownClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const FORCE_KILL_AFTER_MS = 1500;
const KILL_GRACE_MS = 1000;
const POLL_MS = 10;

/**
 * Mirrors Effect's ChildProcess `forceKillAfter`, which T3 Code's dev runner sets: signal the
 * group, SIGKILL it when a member outlives the wait, then give the kill a moment to land.
 */
export const terminateGroup = async (
  group: ProcessGroup,
  signal: NodeJS.Signals,
  clock = realClock,
) => {
  const waitForExit = async (ms: number) => {
    const deadline = clock.now() + ms;
    while (group.isAlive() && clock.now() < deadline) await clock.sleep(POLL_MS);
  };
  group.signal(signal);
  await waitForExit(FORCE_KILL_AFTER_MS);
  if (!group.isAlive()) return;
  group.signal("SIGKILL");
  await waitForExit(KILL_GRACE_MS);
};

const platformLayer = Layer.mergeAll(NodeFileSystem.layer, NodePlatformPath.layer);
const isStateDirInUse = Schema.is(DevRunnerStateDirInUseError);
const isMemoryLimitHit = Schema.is(DevRunnerMemoryLimitError);

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const isDesktop = args.mode === "dev:desktop";
  const homeDir = NodePath.resolve(args.homeDir ?? NodePath.join(checkout, ".toolspell"));
  const running = args.mode === "dev:web" ? runningServerPort(homeDir) : undefined;
  // Read before any child exists: a bad setting must not leave a stack behind.
  const memoryLimitGb = args.memoryLimitGb ?? devMemoryLimitGbEnv();
  const memoryLimitBytes =
    memoryLimitGb === undefined ? defaultDevMemoryLimitBytes() : memoryLimitGb * 1024 ** 3;
  const ports = await resolvePorts(
    args.mode,
    offsetFor(devRunnerEnv(), checkout),
    (port) => isPortFree(port),
    running,
  );
  if ("busyWebPort" in ports) {
    const port = ports.busyWebPort;
    process.stderr.write(
      `[dev-runner] web port ${port} is held${describeListener(port)}. dev:server advertises it ` +
        `for this checkout, so dev:web does not move. Stop that process, or start both ` +
        `dev:server and dev:web with the same free TOOLSPELL_PORT_OFFSET.\n`,
    );
    process.exit(1);
  }
  const { serverPort, webPort, cdpPort } = ports;

  // dev:web starts no server, so it shares the home with the runner that does.
  const lockScope = Scope.makeUnsafe();
  if (args.mode !== "dev:web") {
    await Effect.runPromise(
      acquireDevRunnerLock(
        homeStateDir(homeDir),
        `pid ${process.pid}, ${args.mode}, server port ${serverPort}, web port ${webPort}`,
      ).pipe(Scope.provide(lockScope), Effect.provide(platformLayer)),
    ).catch((error: unknown) => {
      if (!isStateDirInUse(error)) throw error;
      process.stderr.write(`[dev-runner] ${error.message}\n`);
      process.exit(1);
    });
  }

  if (args.mode === "dev:web" && running === undefined) {
    process.stdout.write(
      `[dev-runner] no server is running in ${homeDir}; proxying to its default port ${serverPort}\n`,
    );
  }

  // dev:desktop's window scheme forwards to Vite where only Vite can listen: `localhost` binds one
  // family, so another process could hold the other one.
  const webHost = args.host ?? (isDesktop ? "127.0.0.1" : undefined);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TOOLSPELL_HOME: homeDir,
    // Browsers only talk to Vite, so the server stays on loopback whatever the shell sets.
    TOOLSPELL_HOST: "127.0.0.1",
    TOOLSPELL_PORT: String(serverPort),
    // Vite's address. The server prints it in links; dev:desktop's app forwards its window there
    // and names it to the server it starts. No server origin goes into the bundle: the desktop
    // window gets the server's address from the bridge at runtime. vite.config.ts pins HMR to
    // dev:desktop's default host.
    TOOLSPELL_WEB_URL: `http://${webHost && webHost !== "0.0.0.0" ? webHost : "localhost"}:${webPort}`,
    PORT: String(webPort),
    // Browsers only talk to Vite, which proxies to the server, so only Vite is exposed.
    ...(webHost ? { TOOLSPELL_WEB_HOST: webHost } : {}),
    ...(isDesktop
      ? {
          TOOLSPELL_DESKTOP_CDP_PORT: String(cdpPort),
          // Vite answers proveDevWeb's challenges with it (apps/desktop/src/backend/readiness.ts).
          TOOLSPELL_DEV_WEB_SECRET: NodeCrypto.randomBytes(32).toString("base64url"),
        }
      : {}),
    // The desktop supervisor resolves the mode itself when no flag picked one.
    ...(args.desktop ? { TOOLSPELL_DESKTOP_MODE: args.desktop } : {}),
    ...(args.auditEnv
      ? {
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS,
            `--import=${NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "env-audit.ts")).href}`,
          ]
            .filter(Boolean)
            .join(" "),
        }
      : {}),
  };
  // The dev servers need none of them, and a dev server is code under change.
  const withheld = args.keepSecretEnv ? [] : undeclaredSecrets(env);
  for (const name of withheld) delete env[name];
  if (withheld.length > 0) {
    process.stdout.write(
      `[dev-runner] not passing secret-shaped env vars to the dev servers: ${withheld.join(", ")} (--keep-secret-env passes them)\n`,
    );
  }

  process.stdout.write(
    `[dev-runner] mode=${args.mode} serverPort=${serverPort} webPort=${webPort}${isDesktop ? ` cdpPort=${cdpPort}` : ""} homeDir=${homeDir}\n`,
  );

  // vp does not forward signals to Vite and the server, so teardown stops the whole tree: a
  // process group on POSIX, taskkill /T on Windows, where a detached child gets its own console.
  const [command, commandArgs] = vpCommand(["run", ...MODES[args.mode], "--parallel", "dev"]);
  const child = NodeChildProcess.spawn(command, commandArgs, {
    cwd: checkout,
    env,
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
  const leaderExited = () => child.exitCode !== null || child.signalCode !== null;
  const group: ProcessGroup = {
    // A group outlives its leader while a member runs, and its ID stays reserved until then.
    isAlive: () => !leaderExited() || (child.pid !== undefined && isProcessAlive(-child.pid)),
    signal: (signal) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        if (!leaderExited()) child.kill(signal);
      }
    },
  };
  let stopping: Promise<void> | undefined;
  const stop = (signal: NodeJS.Signals) => {
    if (process.platform === "win32") {
      // An exited leader's PID may already belong to an unrelated process.
      if (child.pid === undefined || leaderExited()) return;
      NodeChildProcess.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
      });
      return;
    }
    stopping ??= terminateGroup(group, signal);
  };
  // SIGBREAK is Ctrl+Break on Windows; elsewhere it never arrives. A closed terminal sends SIGHUP,
  // which would kill the server in the group without running its finalizers.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.on(signal, () => stop(signal === "SIGHUP" ? "SIGTERM" : signal));
  }

  let memoryLimitHit = false;
  const childExited = new Promise<void>((resolve) => {
    child.on("exit", (code, signal) => {
      process.exitCode = memoryLimitHit ? 1 : (code ?? (signal ? 1 : 0));
      // What the leader leaves behind in its group goes with it.
      stop("SIGTERM");
      void (stopping ?? Promise.resolve()).then(() =>
        Effect.runFork(Scope.close(lockScope, Exit.void)),
      );
      resolve();
    });
  });
  await Effect.runPromise(
    Effect.promise(() => childExited).pipe(
      Effect.raceFirst(enforceDevMemoryLimit(memoryLimitBytes)),
      Effect.provide(platformLayer),
    ),
  ).catch(async (error: unknown) => {
    if (!isMemoryLimitHit(error)) {
      stop("SIGTERM");
      await stopping;
      throw error;
    }
    memoryLimitHit = true;
    process.stderr.write(`[dev-runner] ${error.message}\n`);
    stop("SIGTERM");
  });
};

if (import.meta.main) await main();
