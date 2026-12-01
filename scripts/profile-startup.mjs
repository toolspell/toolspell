// Adapted from T3 Code (MIT): scripts/profile-startup.mjs.
// `vp run profile:startup [mode] [dev-runner flags]` profiles every Node process a dev mode starts
// (Electron's main process and the server it spawns included). Opt in by hand with
// TOOLSPELL_STARTUP_PROFILE_DIR=/absolute/path NODE_OPTIONS="--no-node-snapshot --import=/absolute/path/to/this/file".
import * as NodeFS from "node:fs";
import * as NodeInspector from "node:inspector";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeURL from "node:url";

import { profileStartupModules } from "./profile-startup-modules.mjs";

const directory = process.env.TOOLSPELL_STARTUP_PROFILE_DIR;
const isLauncher = process.argv[1] === NodeURL.fileURLToPath(import.meta.url);
if (directory && !isLauncher) {
  NodeFS.mkdirSync(directory, { recursive: true });
  const { threadId } = NodeWorkerThreads;
  const prefix = NodePath.join(directory, `${process.pid}-${threadId}`);
  const origin = NodePerfHooks.performance.timeOrigin;
  const events = [];
  const session = new NodeInspector.Session();
  session.connect();
  session.post("Profiler.setSamplingInterval", { interval: 1000 });
  session.post("Profiler.enable");
  const profileStartTimeUnixMs = origin + NodePerfHooks.performance.now();
  session.post("Profiler.start");

  const moduleDetails = profileStartupModules(session, events, threadId);

  const measure = (name, operation, cat = "module", attributes = {}) => {
    const start = NodePerfHooks.performance.now();
    try {
      return operation();
    } finally {
      events.push({
        name,
        cat,
        ph: "X",
        pid: process.pid,
        tid: threadId,
        ts: (origin + start) * 1000,
        dur: (NodePerfHooks.performance.now() - start) * 1000,
        args: attributes,
      });
    }
  };

  const recordMeasures = (entries) => {
    for (const entry of entries) {
      events.push({
        name: entry.name,
        cat: "startup",
        ph: "X",
        pid: process.pid,
        tid: threadId,
        ts: (origin + entry.startTime) * 1000,
        dur: entry.duration * 1000,
      });
    }
  };
  const observer = new NodePerfHooks.PerformanceObserver((list) =>
    recordMeasures(list.getEntries()),
  );
  observer.observe({ entryTypes: ["measure"] });
  let finished = false;
  const execFileSync = NodeChildProcess.default.execFileSync;
  // A module may have kept a reference to this wrapper; after the capture it only delegates.
  NodeChildProcess.default.execFileSync = function (file, ...args) {
    if (finished) return execFileSync.call(this, file, ...args);
    return measure(
      `execFileSync ${file}`,
      () => execFileSync.call(this, file, ...args),
      "subprocess",
    );
  };
  NodeModule.syncBuiltinESMExports();

  const hooks = NodeModule.registerHooks({
    resolve(specifier, context, next) {
      const attributes = { specifier, parentURL: context.parentURL };
      return measure(
        `resolve ${specifier}`,
        () => {
          const result = next(specifier, context);
          attributes.url = result.url;
          attributes.format = result.format;
          return result;
        },
        "module",
        attributes,
      );
    },
    load(url, context, next) {
      const result = measure(`load ${url}`, () => next(url, context), "module", {
        url,
        format: context.format,
      });
      return moduleDetails.sourceReady(url, result);
    },
  });

  // A failed write must not throw into the profiled process.
  const write = (path, data) => {
    try {
      NodeFS.writeFileSync(path, data);
    } catch (error) {
      console.error(`[profile-startup] Could not write ${path}: ${error.message}`);
    }
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    hooks.deregister();
    moduleDetails.finish();
    recordMeasures(observer.takeRecords());
    observer.disconnect();
    NodeChildProcess.default.execFileSync = execFileSync;
    NodeModule.syncBuiltinESMExports();
    session.post("Profiler.stop", (error, result) => {
      try {
        if (!error) write(`${prefix}.cpuprofile`, JSON.stringify(result.profile));
      } finally {
        session.disconnect();
      }
    });
    write(`${prefix}.modules.json`, JSON.stringify({ traceEvents: events }));
    write(
      `${prefix}.process.json`,
      JSON.stringify({
        pid: process.pid,
        parentPid: process.ppid,
        threadId,
        nodeVersion: process.version,
        executable: process.execPath,
        entry: process.argv[1],
        timeOrigin: origin,
        profileStartTimeUnixMs,
        captureEnd: origin + NodePerfHooks.performance.now(),
        cpu: process.cpuUsage(),
        memory: process.memoryUsage(),
      }),
    );
  };
  // Bound the capture without keeping dev servers or short-lived helpers alive.
  setTimeout(finish, 20_000).unref();
  process.once("exit", finish);
}

if (isLauncher) {
  const output = NodePath.resolve(
    directory ??
      NodePath.join(".toolspell/startup-profiles", new Date().toISOString().replaceAll(":", "-")),
  );
  // A dev-runner mode such as dev:desktop may come first; without one, `dev` runs.
  const [first, ...rest] = process.argv.slice(2);
  const runnerArgs =
    first !== undefined && /^dev(?::|$)/.test(first)
      ? [first, ...rest]
      : ["dev", ...process.argv.slice(2)];
  console.log(`[profile-startup] Writing CPU profiles and timeline events to ${output}`);
  const child = NodeChildProcess.spawn(process.execPath, ["scripts/dev-runner.ts", ...runnerArgs], {
    stdio: "inherit",
    env: {
      ...process.env,
      TOOLSPELL_STARTUP_PROFILE_DIR: output,
      // Node 26's snapshotted loader cannot accept the debugger breakpoint used by this profiler.
      NODE_OPTIONS:
        `${process.env.NODE_OPTIONS ?? ""} --no-node-snapshot --import=${import.meta.url}`.trim(),
    },
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
