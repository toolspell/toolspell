// Adapted from T3 Code (MIT): scripts/metrics/core/run.ts and scripts/scenarios/shell.ts.
// The effectful helpers server-metrics.ts builds on: commands, process probes, the machine
// watcher that records what competed with a run, and alternating A/B rounds.
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { competingBetween, parsePsCpuTime, round, type MachineState } from "./report.ts";

export class MetricsError extends Schema.TaggedError<MetricsError>()("MetricsError", {
  message: Schema.String,
}) {}

/** What a command printed, or none when it is missing or failed. */
export const output = Effect.fn("serverMetrics.output")(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(program, [...args], {
        ...(cwd === undefined ? {} : { cwd }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
      { concurrency: "unbounded" },
    );
    return exitCode === 0 ? Option.some(stdout.trim()) : Option.none<string>();
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
});

const powershell = (script: string) =>
  output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);

/** Milliseconds on a monotonic clock, for intervals only. */
export const nowMs = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1e6);

/** CPU seconds and RSS bytes of one process; a failed or unreadable probe fails the window. */
export const sampleProcess = Effect.fn("serverMetrics.sampleProcess")(function* (pid: number) {
  const platform = yield* HostProcess.Platform;
  const checked = (cpuSeconds: number, rss: number, probe: string) =>
    Number.isFinite(cpuSeconds) && Number.isFinite(rss)
      ? Effect.succeed({ cpuSeconds, rss })
      : Effect.fail(new MetricsError({ message: `could not read process ${pid}: ${probe}` }));
  if (platform === "linux") {
    const fs = yield* FileSystem.FileSystem;
    const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const stat = (yield* read(`/proc/${pid}/stat`)).split(") ")[1]?.split(" ") ?? [];
    const rss = /VmRSS:\s+(\d+)/.exec(yield* read(`/proc/${pid}/status`))?.[1];
    return yield* checked(
      (Number(stat[11]) + Number(stat[12])) / 100,
      rss === undefined ? Number.NaN : Number(rss) * 1024,
      "/proc",
    );
  }
  if (platform === "win32") {
    const line = yield* powershell(
      `$p = Get-Process -Id ${pid}; "$($p.TotalProcessorTime.TotalSeconds) $($p.WorkingSet64)"`,
    );
    const [cpu = "", rss = ""] = Option.getOrElse(line, () => "").split(/\s+/);
    return yield* checked(
      cpu ? Number(cpu) : Number.NaN,
      rss ? Number(rss) : Number.NaN,
      "Get-Process",
    );
  }
  const line = yield* output("ps", ["-o", "rss=,time=", "-p", `${pid}`]);
  const [rss = "", time = ""] = Option.getOrElse(line, () => "")
    .split(/\s+/)
    .filter(Boolean);
  return yield* checked(parsePsCpuTime(time), rss ? Number(rss) * 1024 : Number.NaN, "ps");
});

/** Every process below `pid`; none on Windows, which lists no descendants this way. */
export const descendantsOf = Effect.fn("serverMetrics.descendantsOf")(function* (pid: number) {
  const platform = yield* HostProcess.Platform;
  const children = new Map<number, number[]>();
  const add = (child: number, parent: number) =>
    children.set(parent, [...(children.get(parent) ?? []), child]);
  if (platform === "linux") {
    const fs = yield* FileSystem.FileSystem;
    for (const entry of yield* fs.readDirectory("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const stat = yield* fs
        .readFileString(`/proc/${entry}/stat`)
        .pipe(Effect.orElseSucceed(() => ""));
      const parent = Number(stat.split(") ")[1]?.split(" ")[1]);
      if (parent) add(Number(entry), parent);
    }
  } else if (platform === "darwin") {
    const table = yield* output("ps", ["-A", "-o", "pid=,ppid="]);
    if (Option.isNone(table)) return yield* new MetricsError({ message: "ps listed no processes" });
    for (const line of table.value.split("\n")) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      if (child && parent) add(child, parent);
    }
  } else return [];
  const found: number[] = [];
  const pending = [pid];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const child of children.get(next) ?? []) {
      found.push(child);
      pending.push(child);
    }
  }
  return found;
});

const load1 = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return Option.none<number>();
  if (platform === "linux") {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString("/proc/loadavg").pipe(Effect.option);
    return Option.map(text, (value) => Number(value.split(" ")[0]));
  }
  const text = yield* output("sysctl", ["-n", "vm.loadavg"]);
  return Option.map(text, (value) => Number(value.replace(/[{}]/g, "").trim().split(/\s+/)[0]));
}).pipe(Effect.map(Option.filter(Number.isFinite)));

export const machineLoad = Effect.map(load1, Option.getOrNull);

/** Comm names of the processes that compete with a measured server on a developer's machine. */
const COMPETING = /^(node|node-MainThread|toolspell|claude|codex|vite|pnpm)/;

/**
 * CPU seconds of every competing process outside this script's own tree, keyed by pid and start
 * time so a reused pid is a new process. Linux only; elsewhere the run records the load only.
 */
const competingCpuSeconds = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return Option.none<ReadonlyMap<string, number>>();
  const fs = yield* FileSystem.FileSystem;
  const self = Number(yield* fs.readLink("/proc/self"));
  const parents = new Map<number, number>();
  const cpu = new Map<number, { key: string; seconds: number }>();
  for (const entry of yield* fs.readDirectory("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = yield* fs
      .readFileString(`/proc/${entry}/stat`)
      .pipe(Effect.orElseSucceed(() => ""));
    const open = stat.indexOf(" (");
    const close = stat.lastIndexOf(") ");
    if (open < 0 || close < 0) continue;
    const fields = stat.slice(close + 2).split(" ");
    const pid = Number(entry);
    parents.set(pid, Number(fields[1]));
    if (COMPETING.test(stat.slice(open + 2, close))) {
      // Fields after the name start at the state, field 3: utime 14, stime 15, starttime 22.
      cpu.set(pid, {
        key: `${pid}:${fields[19]}`,
        seconds: (Number(fields[11]) + Number(fields[12])) / 100,
      });
    }
  }
  const ours = (pid: number) => {
    for (let at: number | undefined = pid; at !== undefined && at > 1; at = parents.get(at)) {
      if (at === self) return true;
    }
    return false;
  };
  return Option.some(
    new Map([...cpu].filter(([pid]) => !ours(pid)).map(([, { key, seconds }]) => [key, seconds])),
  );
}).pipe(Effect.orElseSucceed(() => Option.none<ReadonlyMap<string, number>>()));

/**
 * Starts watching the machine for one run; the returned effect reads what competed with it: the
 * highest 1-minute load seen and the cores other processes kept busy.
 */
export const watchMachine = Effect.gen(function* () {
  const startedAt = yield* nowMs;
  const loads: number[] = [];
  // Unknown once any read fails, so a partial sum never passes for the whole run.
  let competing: Option.Option<number> = Option.some(0);
  let previous = yield* competingCpuSeconds;
  if (Option.isNone(previous)) competing = Option.none();
  const reading = yield* Semaphore.make(1);
  const read = Effect.gen(function* () {
    loads.push(...Option.toArray(yield* load1));
    if (Option.isNone(previous) || Option.isNone(competing)) return;
    const next = yield* competingCpuSeconds;
    if (Option.isNone(next)) {
      competing = Option.none();
      return;
    }
    competing = Option.some(competing.value + competingBetween(previous.value, next.value));
    previous = next;
  }).pipe(reading.withPermits(1));
  yield* read;
  // Reading through the run, not only at its ends, keeps a busy process that exits mid-run.
  yield* read.pipe(Effect.delay(Duration.seconds(10)), Effect.forever, Effect.forkScoped);
  return Effect.gen(function* () {
    yield* read;
    const elapsed = ((yield* nowMs) - startedAt) / 1_000;
    const machine: MachineState = {
      load1: loads.length ? round(Math.max(...loads), 2) : null,
      otherCpuCores:
        Option.isSome(competing) && elapsed > 0 ? round(competing.value / elapsed, 2) : null,
      minutes: round(elapsed / 60, 1),
    };
    return machine;
  });
});

/**
 * Runs A and B alternately, saving a side after each of its runs so a failure keeps the finished
 * runs. On a failure it reports how many runs of each side reached disk.
 */
export const runAbRounds = Effect.fn("serverMetrics.abRounds")(function* <
  A,
  S,
  E,
  R,
  ES,
  RS,
>(options: {
  readonly rounds: number;
  readonly outDir: string;
  readonly runSide: (side: 0 | 1) => Effect.Effect<A, E, R>;
  readonly save: (side: 0 | 1, runs: ReadonlyArray<A>) => Effect.Effect<S, ES, RS>;
}) {
  const runs: [A[], A[]] = [[], []];
  const persisted = [0, 0];
  const saveSide = Effect.fn("serverMetrics.abSave")(function* (side: 0 | 1) {
    const count = runs[side].length;
    const saved = yield* options.save(side, runs[side]);
    persisted[side] = count;
    return saved;
  });
  const saved: [S, S] = [yield* saveSide(0), yield* saveSide(1)];
  yield* Effect.gen(function* () {
    for (let round = 0; round < options.rounds; round++) {
      // A B, then B A, so a drift in machine load lands on both sides.
      for (const side of round % 2 === 0 ? ([0, 1] as const) : ([1, 0] as const)) {
        yield* Console.error(`round ${round + 1}/${options.rounds}: ${side === 0 ? "A" : "B"}`);
        runs[side].push(yield* options.runSide(side));
        saved[side] = yield* saveSide(side);
      }
    }
  }).pipe(
    Effect.onError(() =>
      Console.error(
        `ab stopped early; ${options.outDir} keeps ${persisted[0]} A and ${persisted[1]} B runs`,
      ),
    ),
  );
  return saved;
});
