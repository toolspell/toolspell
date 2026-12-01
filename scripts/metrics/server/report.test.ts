// Adapted from T3 Code (MIT): scripts/metrics/server/server-metrics.test.ts and
// scripts/metrics/core/report.test.ts.
import { describe, expect, it } from "vite-plus/test";

import {
  compareMetrics,
  competingBetween,
  describeFailure,
  type Floors,
  loadWarnings,
  noisePairProblem,
  noiseReport,
  noiseRule,
  noisePlatformProblem,
  parsePsCpuTime,
  parseRunSelection,
  runMismatch,
  type ServerMetrics,
  slope,
  spread,
  workingJobs,
} from "./report.ts";

type Quiet = {
  cpuPct: number;
  wakeupsPerSec: number | null;
  rssPeakMB: number;
  loopDelayP99Ms?: number;
  loopDelayMaxMs?: number;
  gcPauseMs?: number;
};
const loopAtRest = {
  loopDelayP50Ms: 0.1,
  loopDelayP99Ms: 1.5,
  loopDelayMaxMs: 8,
  loopSamples: 2_900,
  gcCount: 12,
  gcPauseMs: 6,
};
const meta = { commit: "abc", platform: "linux-x64" };
const quietRuns = (...runs: Quiet[]) =>
  ({
    meta,
    runs: runs.map((quiet) => ({
      quiet: { ...loopAtRest, ...quiet, rssMB: 500, heapAfterGcMB: 200 },
    })),
  }) satisfies ServerMetrics;
const base: Quiet = { cpuPct: 0.3, wakeupsPerSec: 7, rssPeakMB: 500 };
const cpuRuns = (...values: number[]) =>
  quietRuns(...values.map((cpuPct) => Object.assign({}, base, { cpuPct })));

// Fixed floors, so these cases test how compare gates rather than the default table.
const gated: Floors = {
  platform: "linux-x64",
  floors: {
    "quiet.cpuPct": { floor: 1, gate: true },
    "quiet.wakeupsPerSec": { floor: 20, gate: true },
    "quiet.rssPeakMB": { floor: 15, gate: true },
    "quiet.rssMB": { floor: 15, gate: true },
    "quiet.heapAfterGcMB": { floor: 15, gate: true },
    "quiet.loopDelayP99Ms": { floor: 5, gate: true },
    "quiet.loopDelayMaxMs": { floor: 20, gate: true },
    "quiet.gcPauseMs": { floor: 10, gate: true },
  },
};

describe("compareMetrics", () => {
  it.each([
    ["a CPU jump past both the percentage and the floor", { cpuPct: 18.6 }, ["quiet.cpuPct"], []],
    ["a large relative change under the 1 point CPU floor", { cpuPct: 0.9 }, [], []],
    ["RSS growth under the 15 MB floor", { rssPeakMB: 512 }, [], []],
    ["RSS growth past it", { rssPeakMB: 585 }, ["quiet.rssPeakMB"], []],
    ["a doubled p99 loop delay under the 5 ms floor", { loopDelayP99Ms: 3 }, [], []],
    ["a p99 loop delay past it", { loopDelayP99Ms: 40 }, ["quiet.loopDelayP99Ms"], []],
    ["one longer stall under the 20 ms max floor", { loopDelayMaxMs: 25 }, [], []],
    ["GC pauses past the 10 ms floor", { gcPauseMs: 30 }, ["quiet.gcPauseMs"], []],
    ["an improvement past the floors", { cpuPct: 0.1, rssPeakMB: 400 }, [], ["quiet.rssPeakMB"]],
  ])("one run each: %s", (_name, change, regressed, improved) => {
    const result = compareMetrics(quietRuns(base), quietRuns({ ...base, ...change }), 10, gated);
    expect(result.regressed).toEqual(regressed);
    expect(result.improved).toEqual(improved);
  });

  it("shows a metric missing on one side as n/a, not as a change", () => {
    const before = quietRuns({ ...base, wakeupsPerSec: null });
    const result = compareMetrics(before, quietRuns({ ...base, wakeupsPerSec: 50 }));
    expect(result.regressed).toEqual([]);
    expect(result.table).toContain("| quiet.wakeupsPerSec | – | 50 | n/a | | |");
  });

  it("flags repeated runs only when the whole interval clears the limit", () => {
    const steady = cpuRuns(26.1, 27.4, 25.8);
    const fixed = cpuRuns(2.2, 2.5, 2.1);
    expect(compareMetrics(steady, fixed, 10, gated).improved).toContain("quiet.cpuPct");
    expect(compareMetrics(fixed, steady, 10, gated).regressed).toContain("quiet.cpuPct");
    // The medians differ by 2.8 points, past the floor, but a resampled median can match.
    expect(compareMetrics(fixed, cpuRuns(2.2, 5, 9), 10, gated).regressed).toEqual([]);
  });

  it("compares the unequal run counts an ab that stopped early leaves", () => {
    const steady = cpuRuns(26.1, 27.4, 25.8);
    const partial = compareMetrics(steady, cpuRuns(2.2, 2.5), 10, gated);
    expect(partial.improved).toContain("quiet.cpuPct");
    expect(partial.table).toContain("(3 runs), after `abc` (2 runs)");
    const single = compareMetrics(steady, cpuRuns(2.2), 10, gated);
    expect(single.table).toContain("| quiet.cpuPct | 26.1 | 2.2 | -92% |  | better |");
    expect(compareMetrics(steady, cpuRuns(), 10, gated).compared).toBe(0);
  });

  it("counts the metrics both sides share, leaving out fields that describe a run", () => {
    const startupOnly: ServerMetrics = { meta, runs: [{ startup: { readyMs: 900 } }] };
    expect(compareMetrics(startupOnly, quietRuns(base)).compared).toBe(0);
    // Eleven window fields, less loopSamples.
    expect(compareMetrics(quietRuns(base), quietRuns(base)).compared).toBe(10);
  });

  it("leaves out the scenarios whose workload differs, with a note, and compares the rest", () => {
    const withWorkload = (workspaces: string): ServerMetrics => ({
      meta: { ...meta, workspaces, runs: 5, soakMinutes: 0, stress: false },
      runs: [{ startup: { readyMs: 900 }, quiet: quietRuns(base).runs[0]!.quiet }],
    });
    const result = compareMetrics(withWorkload("0"), withWorkload("0,5,10,20"));
    expect(result.compared).toBe(1);
    expect(result.table).not.toContain("quiet.cpuPct");
    expect(result.warnings).toEqual([
      "quiet: workspaces was 0 before and 0,5,10,20 after, so those metrics are left out",
    ]);
  });

  it.each([
    ["a drop", 120, ["working.active.5.jobsPerMin"], []],
    ["a rise", 200, [], ["working.active.5.jobsPerMin"]],
  ])("treats %s in jobs per minute as the reverse of a latency", (_name, after, worse, better) => {
    const working = (jobsPerMin: number): ServerMetrics => ({
      meta,
      runs: [
        {
          working: {
            active: {
              "5": {
                ...loopAtRest,
                cpuPct: 3,
                wakeupsPerSec: 100,
                rssPeakMB: 200,
                rssMB: 180,
                heapAfterGcMB: 30,
                jobsPerMin,
                toStartedMs: { median: 10, p90: 12 },
                doneLagMs: { median: 10, p90: 14 },
                jobMs: { median: 1_630, p90: 1_640 },
              },
            },
            heapMBPerWorkspace: 0.1,
            rssMBPerWorkspace: 0.2,
            cpuPctPerWorkspace: 0.3,
            loopDelayP99MsPerWorkspace: 0,
          },
        },
      ],
    });
    const result = compareMetrics(working(160), working(after));
    expect(result.regressed).toEqual(worse);
    expect(result.improved).toEqual(better);
  });
});

describe("compareMetrics with floors", () => {
  const floors = (gate: boolean): Floors => ({
    platform: "linux-x64",
    floors: { "quiet.loopDelayMaxMs": { floor: 20, gate } },
  });

  it.each([
    ["a gated metric past its floor", true, ["quiet.loopDelayMaxMs"], []],
    ["an ungated metric far past its floor", false, [], ["quiet.loopDelayMaxMs"]],
  ])("%s", (_name, gate, regressed, noisy) => {
    const after = quietRuns({ ...base, loopDelayMaxMs: 300 });
    const result = compareMetrics(quietRuns(base), after, 10, floors(gate));
    expect(result.regressed).toEqual(regressed);
    expect(result.noisy).toEqual(noisy);
  });

  it("marks an ungated metric in the table either way", () => {
    const result = compareMetrics(quietRuns(base), quietRuns(base), 10, floors(false));
    expect(result.table).toContain("| quiet.loopDelayMaxMs | 8 | 8 | 0% |  | noisy |");
  });

  it("ignores floors from another platform, with a warning", () => {
    const mac: Floors = { ...floors(true), platform: "darwin-arm64" };
    const result = compareMetrics(quietRuns(base), quietRuns(base), 10, mac);
    expect(result.warnings).toEqual([
      "the floors come from darwin-arm64 and a file from linux-x64, so the default floors apply",
    ]);
  });

  it("falls back to the default rules for a metric the floors do not name", () => {
    expect(noiseRule("rest.cpuPct", floors(true))).toEqual(noiseRule("rest.cpuPct"));
    expect(noiseRule("quiet.loopDelayMaxMs", floors(true))).toEqual({ floor: 20, gate: true });
  });
});

describe("noiseReport", () => {
  it.each([
    // Resampled medians differ by -0.3 to 1.1: half-width 0.7, so the floor is 0.35.
    ["the A/A interval", cpuRuns(2, 2.2, 2.4), cpuRuns(2.1, 3.1, 2.3), 0.7, 0.1, 0.35],
    // Constant sides: no interval, and medians 2 and 3.25 differ by 1.25.
    ["the A/A median difference", cpuRuns(2, 2), cpuRuns(3.25, 3.25), 0, 1.25, 1.3],
  ])("estimates a floor from %s, rounded up", (_name, a, b, halfWidth, aaDifference, floor) => {
    const { rows, floors } = noiseReport([[a, b]]);
    const row = rows.find(({ metric }) => metric === "quiet.cpuPct");
    expect(row).toMatchObject({ halfWidth, aaDifference, floor });
    expect(floors.floors["quiet.cpuPct"]?.floor).toBe(floor);
    expect(floors.platform).toBe("linux-x64");
  });

  it("takes the widest pair, and calls a metric noisy when its interval passes half its median", () => {
    const quiet = [cpuRuns(2, 2.1), cpuRuns(2, 2.1)] as const;
    const wild = [cpuRuns(1, 4), cpuRuns(2, 2)] as const;
    const row = noiseReport([quiet, wild]).rows.find(({ metric }) => metric === "quiet.cpuPct");
    expect(row?.halfWidth).toBe(1.5);
    expect(row?.gate).toBe(false);
  });

  it("leaves out fields that describe a run", () => {
    const withMachine = (metrics: ServerMetrics): ServerMetrics => ({
      ...metrics,
      runs: metrics.runs.map((run) => ({
        ...run,
        machine: { load1: 3, otherCpuCores: 1, minutes: 9 },
      })),
    });
    const metrics = noiseReport([[withMachine(cpuRuns(1)), withMachine(cpuRuns(1))]]).rows.map(
      ({ metric }) => metric,
    );
    expect(metrics.some((metric) => metric.startsWith("machine."))).toBe(false);
    expect(metrics).not.toContain("quiet.loopSamples");
  });
});

describe("noisePlatformProblem", () => {
  const on = (platform: string): ServerMetrics => ({ meta: { ...meta, platform }, runs: [] });
  it.each([
    [
      "one platform",
      [
        ["x/a.json", on("linux-x64")],
        ["y/b.json", on("linux-x64")],
      ],
      undefined,
    ],
    [
      "pairs from two platforms",
      [
        ["x/a.json", on("linux-x64")],
        ["y/a.json", on("darwin-arm64")],
      ],
      "x/a.json is linux-x64 and y/a.json darwin-arm64; noise floors need one platform",
    ],
  ] as const)("%s", (_name, files, problem) => {
    expect(noisePlatformProblem(files)).toBe(problem);
  });
});

describe("noisePairProblem", () => {
  const at = (commit: string | null): ServerMetrics => ({ meta: { ...meta, commit }, runs: [] });
  it.each([
    ["one commit against itself", at("abc"), at("abc"), undefined],
    [
      "an A/B directory",
      at("abc"),
      at("def"),
      "ab-out: a.json is abc and b.json def; noise floors need one commit against itself",
    ],
    [
      "a file with no commit",
      at(null),
      at(null),
      "ab-out: a.json or b.json records no commit, so it cannot be shown to be an A/A run",
    ],
  ])("%s", (_name, a, b, problem) => {
    expect(noisePairProblem("ab-out", a, b)).toBe(problem);
  });
});

describe("loadWarnings", () => {
  const loaded = (cpus: number | null, ...machines: Array<[number | null, number | null]>) =>
    ({
      meta: { ...meta, cpus },
      runs: machines.map(([load1, otherCpuCores]) => ({
        machine: { load1, otherCpuCores, minutes: 10 },
      })),
    }) satisfies ServerMetrics;
  it.each([
    ["a quiet machine", loaded(16, [4, 1], [5, 2]), 0],
    ["load past 0.75 per CPU with other processes unknown", loaded(16, [4, null], [12.5, null]), 1],
    ["high load while other processes stayed idle", loaded(16, [21, 1]), 0],
    ["other processes on a quarter of the cores", loaded(16, [4, 4.1]), 1],
    ["no CPU count", loaded(null, [40, 40]), 0],
  ])("%s", (_name, metrics, count) => {
    expect(loadWarnings("before", metrics)).toHaveLength(count);
  });

  it("names the worst run, and is reported by compareMetrics", () => {
    expect(loadWarnings("after", loaded(16, [13, 4.5], [14.2, 5]))[0]).toContain(
      "after ran under heavy load in 2 of 2 runs (load up to 14.2 on 16 CPUs, other processes up to 5 cores)",
    );
    expect(compareMetrics(quietRuns(base), loaded(16, [20, null])).warnings).toHaveLength(1);
  });
});

describe("runMismatch", () => {
  const withMeta = (extra: Record<string, string>): ServerMetrics => ({
    meta: { ...meta, ...extra },
    runs: [],
  });
  it.each([
    ["two full runs", withMeta({ profile: "full" }), withMeta({ profile: "full" }), false],
    ["two quick runs", withMeta({ profile: "quick" }), withMeta({ profile: "quick" }), false],
    ["a full run against a quick one", withMeta({}), withMeta({ profile: "quick" }), true],
    [
      "one checkout's .env setting what the other's does not",
      withMeta({ dotEnv: "" }),
      withMeta({ dotEnv: "TOOLSPELL_LOG_LEVEL #1x" }),
      true,
    ],
  ])("%s", (_name, before, after, refused) => {
    expect(runMismatch(before, after) !== undefined).toBe(refused);
  });
});

describe("workingJobs", () => {
  const job = (dispatchedAt: number, doneAt: number) => ({
    dispatchedAt,
    doneAt,
    toStartedMs: 5,
    doneLagMs: 2,
    toDoneMs: doneAt - dispatchedAt,
  });
  it("counts jobs finishing in the window, timing only those dispatched in it too", () => {
    expect(
      workingJobs([job(0, 5_000), job(1_000, 40_000), job(55_000, 70_000)], 1_000, 61_000),
    ).toEqual({
      jobsPerMin: 2,
      toStartedMs: { median: 5, p90: 5 },
      doneLagMs: { median: 2, p90: 2 },
      jobMs: { median: 39_000, p90: 39_000 },
    });
    expect(workingJobs([job(0, 30_000)], 1_000, 61_000)).toEqual({
      jobsPerMin: 1,
      toStartedMs: null,
      doneLagMs: null,
      jobMs: null,
    });
  });
});

describe("spread", () => {
  it("takes nearest-rank values, so p90 of few samples was measured", () => {
    expect(spread([10, 20, 30, 40, 50, 60, 70, 80, 90, 100])).toEqual({ median: 50, p90: 90 });
    expect(spread([5, 1, 3])).toEqual({ median: 3, p90: 5 });
    expect(spread([])).toEqual({ median: 0, p90: 0 });
  });
});

describe("slope", () => {
  it("fits the cost per workspace", () => {
    expect(
      slope([
        [0, 175],
        [5, 180],
        [10, 185],
        [20, 195],
      ]),
    ).toBeCloseTo(1);
    expect(slope([[5, 1]])).toBe(0);
  });
});

describe("parsePsCpuTime", () => {
  it.each([
    ["0:00.00", 0],
    ["1:02.50", 62.5],
    ["1:00:00.00", 3600],
    ["2-01:00:00", 2 * 86_400 + 3600],
    ["1-02:03", Number.NaN],
    ["", Number.NaN],
    ["1:2:3:4", Number.NaN],
  ])("%s", (text, seconds) => {
    expect(parsePsCpuTime(text)).toBe(seconds);
  });
});

describe("parseRunSelection", () => {
  const scenarios = ["rest", "quiet", "working"];
  const ascending = { error: "--workspaces takes ascending counts such as 0,5,10,20" };
  it.each([
    [
      "the default counts",
      { only: "", workspaces: "0,5,10,20", soak: 0 },
      { only: [], workspaces: [0, 5, 10, 20] },
    ],
    ["descending counts", { only: "", workspaces: "5,20,10", soak: 0 }, ascending],
    ["an empty count", { only: "", workspaces: "0,,10", soak: 0 }, ascending],
    [
      "named scenarios",
      { only: "rest,quiet", workspaces: "0", soak: 0 },
      { only: ["rest", "quiet"], workspaces: [0] },
    ],
    [
      "an unknown scenario",
      { only: "rest,idle", workspaces: "0", soak: 0 },
      { error: "unknown scenario: idle" },
    ],
    ["a soak alone", { only: "", workspaces: "0", soak: 10 }, { only: ["none"], workspaces: [0] }],
    [
      "a soak with scenarios",
      { only: "rest", workspaces: "0", soak: 10 },
      { only: ["rest"], workspaces: [0] },
    ],
    [
      "a negative soak",
      { only: "", workspaces: "0", soak: -1 },
      { error: "--soak takes minutes, 0 for none" },
    ],
  ])("%s", (_name, input, expected) => {
    expect(parseRunSelection({ ...input, scenarios })).toEqual(expected);
  });
});

describe("competingBetween", () => {
  it.each([
    ["a process that kept running", [["10:500", 900]], [["10:500", 960]], 60],
    ["a new process, counted whole", [], [["11:700", 30]], 30],
    ["a reused pid is a new process", [["10:500", 900]], [["10:800", 300]], 300],
    ["a process that exited is lost", [["10:500", 900]], [], 0],
  ] as const)("%s", (_name, before, after, seconds) => {
    expect(competingBetween(new Map(before), new Map(after))).toBe(seconds);
  });
});

describe("describeFailure", () => {
  it.each([
    ["a plain error", new Error("boom"), "boom"],
    [
      "an RPC error wrapping the server's",
      new Error("RpcClientError", { cause: new Error("Command x was rejected") }),
      "RpcClientError: Command x was rejected",
    ],
    ["a tagged error with no message", { _tag: "TimeoutError" }, "TimeoutError"],
    [
      "a cause that repeats its wrapper",
      new Error("lost: gone", { cause: new Error("gone") }),
      "lost: gone",
    ],
    ["a string", "exit 1", "exit 1"],
  ])("%s", (_name, error, expected) => {
    expect(describeFailure(error)).toBe(expected);
  });
});
