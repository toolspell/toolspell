// Adapted from T3 Code (MIT): apps/desktop/scripts/ensure-electron-runtime.mjs
// Electron has no install script; `require("electron")` downloads a missing binary, and parallel
// callers race to extract it into the same dist/. This installs it once, before anyone loads it.
// Unlike T3 Code, installs hold a lock and never fall back to a download without checksums.
// @effect-diagnostics nodeBuiltinImport:off - a plain Node setup script that runs before any Effect runtime.
// @effect-diagnostics globalDate:off - a plain Node setup script that runs before any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const require = NodeModule.createRequire(import.meta.url);
const hostPlatform = NodeOS.platform();

const LOCK_POLL_MS = 250;
// install.js downloads about 130 MB; a waiter gives up after this long, and a lock this old whose
// pid now belongs to another process is taken over.
const LOCK_TIMEOUT_MS = 15 * 60_000;
// How long a lock may lack its owner record, and a reclaimer may hold its turn, before they count as dead.
const LOCK_GRACE_MS = 5_000;
// `ps` reports start times in whole seconds.
const START_TIME_TOLERANCE_MS = 3_000;

const getPlatformPath = () => {
  switch (hostPlatform) {
    case "darwin":
      return "Electron.app/Contents/MacOS/Electron";
    case "freebsd":
    case "openbsd":
    case "linux":
      return "electron";
    case "win32":
      return "electron.exe";
    default:
      throw new Error(`Electron builds are not available on platform: ${hostPlatform}`);
  }
};

const macFramework = (electronDir: string) =>
  NodePath.join(
    electronDir,
    "dist",
    "Electron.app",
    "Contents",
    "Frameworks",
    "Electron Framework.framework",
    "Electron Framework",
  );

const requiredRuntimePaths = (electronDir: string, platformPath: string) => {
  const paths = [NodePath.join(electronDir, "dist", platformPath)];
  if (hostPlatform === "darwin") {
    paths.push(
      NodePath.join(electronDir, "dist", "Electron.app", "Contents", "Info.plist"),
      macFramework(electronDir),
    );
  }
  return paths;
};

// Thin 32/64-bit Mach-O in either byte order, and universal (fat) binaries.
const MACH_O_MAGIC = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe]);

const isMachO = (filePath: string) => {
  const header = Buffer.alloc(4);
  const fd = NodeFS.openSync(filePath, "r");
  try {
    return NodeFS.readSync(fd, header, 0, 4, 0) === 4 && MACH_O_MAGIC.has(header.readUInt32BE(0));
  } finally {
    NodeFS.closeSync(fd);
  }
};

const missingRuntimePaths = (electronDir: string, platformPath: string) =>
  requiredRuntimePaths(electronDir, platformPath).filter((path) => !NodeFS.existsSync(path));

// A half-extracted or text placeholder binary passes an existence check on macOS.
const invalidRuntimePaths = (electronDir: string, platformPath: string) =>
  hostPlatform !== "darwin"
    ? []
    : [NodePath.join(electronDir, "dist", platformPath), macFramework(electronDir)].filter(
        (path) => NodeFS.existsSync(path) && !isMachO(path),
      );

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Reads a file another process may be writing or removing; a missing file reads as empty. */
const readText = (path: string) => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
};

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Milliseconds since `path` last changed, or undefined when it is gone. */
const ageOf = (path: string) => {
  try {
    return Date.now() - NodeFS.statSync(path).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

/** This process's owner record: its pid and start time, which a reused pid does not share. */
export const ownerRecord = () =>
  `${process.pid} ${Math.round(Date.now() - process.uptime() * 1000)}`;

/** When process `pid` started, in epoch milliseconds, or undefined when the OS does not say. */
const processStartTime = (pid: number) => {
  const result =
    hostPlatform === "win32"
      ? NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString("o")`,
          ],
          { encoding: "utf8" },
        )
      : NodeChildProcess.spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
          encoding: "utf8",
          env: { ...process.env, LC_ALL: "C" },
        });
  const startedAt = Date.parse(result.stdout?.trim() ?? "");
  return result.status === 0 && Number.isFinite(startedAt) ? startedAt : undefined;
};

/** A lock as one waiter saw it: `ino` tells a recreated lock from the one observed. */
export interface LockObservation {
  readonly ino: number;
  readonly record: string;
  readonly ageMs: number;
}

/** Reads the lock's owner record (`<pid> <start time>`), or undefined when the lock is gone. */
const observeLock = (lockDir: string): LockObservation | undefined => {
  const ownerFile = NodePath.join(lockDir, "owner");
  let ino: number;
  try {
    ino = NodeFS.statSync(lockDir).ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const record = readText(ownerFile);
  const ageMs = ageOf(ownerFile) ?? ageOf(lockDir);
  return ageMs === undefined ? undefined : { ino, record, ageMs };
};

/**
 * Whether the lock's owner is gone. The lock lives in node_modules and survives reboots, so a live
 * pid only keeps a lock older than the timeout while it still belongs to the recorded process.
 */
const isStale = (
  lock: LockObservation,
  timeoutMs: number,
  startTimeOf: (pid: number) => number | undefined,
) => {
  const match = /^(\d+) (\d+)$/.exec(lock.record);
  // The owner writes its record right after mkdir, so one still missing after the grace died first.
  if (!match) return lock.ageMs > LOCK_GRACE_MS;
  const pid = Number(match[1]);
  if (!isAlive(pid)) return true;
  if (lock.ageMs <= timeoutMs) return false;
  const startedAt = startTimeOf(pid);
  return (
    startedAt !== undefined && Math.abs(startedAt - Number(match[2])) > START_TIME_TOLERANCE_MS
  );
};

/**
 * Takes the next `reclaim.<n>` turn; mkdir lets one waiter win it. A turn older than the grace
 * belongs to a reclaimer that died holding it, so the next one opens.
 */
const takeReclaimTurn = (lockDir: string) => {
  let names: Array<string>;
  try {
    names = NodeFS.readdirSync(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const last = Math.max(
    0,
    ...names.flatMap((name) => /^reclaim\.(\d+)$/.exec(name)?.[1] ?? []).map(Number),
  );
  if (last > 0 && !((ageOf(NodePath.join(lockDir, `reclaim.${last}`)) ?? 0) > LOCK_GRACE_MS)) {
    return undefined;
  }
  const turn = NodePath.join(lockDir, `reclaim.${last + 1}`);
  try {
    NodeFS.mkdirSync(turn);
    return turn;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOENT") return undefined;
    throw error;
  }
};

/**
 * Removes the lock only if it is still the one observed stale. Waiters take reclaim turns, so
 * none removes a lock another process acquired after the stale observation.
 */
export const reclaimStaleLock = (lockDir: string, stale: LockObservation) => {
  const turn = takeReclaimTurn(lockDir);
  if (turn === undefined) return false;
  const current = observeLock(lockDir);
  if (current?.ino === stale.ino && current.record === stale.record) {
    NodeFS.rmSync(lockDir, { recursive: true, force: true });
    return true;
  }
  NodeFS.rmSync(turn, { recursive: true, force: true });
  return false;
};

/**
 * Runs `install` when `needsInstall` holds, at most one process at a time: mkdir is atomic, and
 * a process that waited re-checks before installing, so it never resets a finished install.
 */
export const installOnce = (options: {
  readonly lockDir: string;
  readonly needsInstall: () => boolean;
  readonly install: () => void;
  readonly onWait?: () => void;
  readonly timeoutMs?: number;
}) => {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const startTimes = new Map<number, number | undefined>();
  const startTimeOf = (pid: number) => {
    if (!startTimes.has(pid)) startTimes.set(pid, processStartTime(pid));
    return startTimes.get(pid);
  };
  let waiting = false;
  for (;;) {
    try {
      NodeFS.mkdirSync(options.lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const lock = observeLock(options.lockDir);
    if (lock === undefined) continue;
    if (isStale(lock, timeoutMs, startTimeOf) && reclaimStaleLock(options.lockDir, lock)) continue;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for another Electron install to finish. If none is running, delete ${options.lockDir}.`,
      );
    }
    if (!waiting) options.onWait?.();
    waiting = true;
    sleepSync(LOCK_POLL_MS);
  }
  try {
    NodeFS.writeFileSync(NodePath.join(options.lockDir, "owner"), ownerRecord());
    if (options.needsInstall()) options.install();
  } finally {
    NodeFS.rmSync(options.lockDir, { recursive: true, force: true });
  }
};

// install.js goes through @electron/get, which reuses its download cache (~/.cache/electron,
// ~/Library/Caches/electron) and verifies the bundled checksums.
const installElectron = (electronDir: string) => {
  NodeFS.rmSync(NodePath.join(electronDir, "dist"), { recursive: true, force: true });
  NodeFS.rmSync(NodePath.join(electronDir, "path.txt"), { force: true });
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(electronDir, "install.js")],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  if (result.status !== 0) {
    throw new Error(
      `Electron's install.js failed (exit code ${result.status ?? "unknown"}); see its output above. Check the network or proxy, then run \`vp run --filter @toolspell/desktop ensure:electron\` again.`,
    );
  }
};

/** Installs the Electron binary when it is missing or broken, and returns its path. */
export const ensureElectronRuntime = () => {
  const electronDir = NodePath.dirname(require.resolve("electron/package.json"));
  const platformPath = getPlatformPath();
  const electronPath = NodePath.join(electronDir, "dist", platformPath);
  // `require("electron")` reads the binary's path from here.
  const pathFile = NodePath.join(electronDir, "path.txt");
  const needsInstall = () =>
    missingRuntimePaths(electronDir, platformPath).length > 0 ||
    invalidRuntimePaths(electronDir, platformPath).length > 0 ||
    readText(pathFile) !== platformPath;

  if (!needsInstall()) return electronPath;

  installOnce({
    lockDir: NodePath.join(electronDir, ".install-lock"),
    needsInstall,
    install: () => {
      installElectron(electronDir);
      const missing = missingRuntimePaths(electronDir, platformPath);
      const invalid = invalidRuntimePaths(electronDir, platformPath);
      if (missing.length > 0 || invalid.length > 0) {
        throw new Error(
          `Electron runtime is incomplete after install.js:\n${[...missing, ...invalid].map((path) => `- ${path}`).join("\n")}`,
        );
      }
      if (hostPlatform !== "win32") NodeFS.chmodSync(electronPath, 0o755);
      NodeFS.writeFileSync(pathFile, platformPath);
    },
  });
  return electronPath;
};

/** Vitest globalSetup: runs once in the main process, before any worker starts. */
export const setup = () => {
  ensureElectronRuntime();
};

// `file://${argv[1]}` never matches on Windows (drive letters need `file:///C:/`).
if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(`${ensureElectronRuntime()}\n`);
}
