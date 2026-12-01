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
// install.js downloads about 130 MB; a holder that takes longer than this is presumed hung.
const LOCK_TIMEOUT_MS = 15 * 60_000;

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

/** A lock whose owner died, or that a hung owner held past the timeout, is taken over. */
const isStaleLock = (lockDir: string, timeoutMs: number) => {
  const stat = NodeFS.statSync(lockDir, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (Date.now() - stat.mtimeMs > timeoutMs) return true;
  const pid = Number(readText(NodePath.join(lockDir, "pid")));
  // An empty pid file belongs to an owner between mkdir and writing it.
  return pid > 0 && !isAlive(pid);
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
  let waiting = false;
  for (;;) {
    try {
      NodeFS.mkdirSync(options.lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (isStaleLock(options.lockDir, timeoutMs)) {
      NodeFS.rmSync(options.lockDir, { recursive: true, force: true });
      continue;
    }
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
    NodeFS.writeFileSync(NodePath.join(options.lockDir, "pid"), String(process.pid));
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
