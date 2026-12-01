// Adapted from T3 Code (MIT): scripts/metrics/server/report.ts and scripts/metrics/core/report.ts.
// The pure half of server-metrics.ts: the JSON it writes, summary statistics, how two files
// compare, the noise floors A/A runs suggest, and what the machine was doing while they ran.
import * as Schema from "effect/Schema";

export const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

const sorted = (values: ReadonlyArray<number>) => values.toSorted((a, b) => a - b);

function median(values: ReadonlyArray<number>) {
  const ordered = sorted(values);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length === 0) return 0;
  return ordered.length % 2 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2;
}

/** Nearest-rank median and p90, so each is a value that was measured. */
export function spread(values: ReadonlyArray<number>) {
  const ordered = sorted(values);
  const at = (q: number) =>
    ordered[Math.min(ordered.length - 1, Math.max(0, Math.ceil(q * ordered.length) - 1))];
  return { median: Math.round(at(0.5) ?? 0), p90: Math.round(at(0.9) ?? 0) };
}

/** Least-squares slope of y over x; 0 with fewer than two distinct x. */
export function slope(points: ReadonlyArray<readonly [number, number]>) {
  if (points.length < 2) return 0;
  const mx = points.reduce((sum, [x]) => sum + x, 0) / points.length;
  const my = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
  const sxx = points.reduce((sum, [x]) => sum + (x - mx) ** 2, 0);
  if (sxx === 0) return 0;
  return points.reduce((sum, [x, y]) => sum + (x - mx) * (y - my), 0) / sxx;
}

/** 95% bootstrap interval of median(b) - median(a), with a fixed seed so reruns agree. */
function bootstrapMedianDifference(a: ReadonlyArray<number>, b: ReadonlyArray<number>) {
  let seed = 0x5eed;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const resample = (values: ReadonlyArray<number>) =>
    median(Array.from(values, () => values[Math.floor(random() * values.length)]!));
  const differences = Array.from({ length: 2_000 }, () => resample(b) - resample(a)).toSorted(
    (x, y) => x - y,
  );
  return [differences[49]!, differences[1_949]!] as const;
}

/** `ps -o time=` CPU time, `[[dd-]hh:]mm:ss[.ss]`, in seconds; NaN for anything else. */
export function parsePsCpuTime(text: string) {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (match === null) return Number.NaN;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/** An error and the errors it wraps as one line, outermost first, repeats left out. */
export function describeFailure(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let at = error; at !== undefined && at !== null && !seen.has(at);) {
    seen.add(at);
    if (typeof at !== "object") {
      parts.push(String(at));
      break;
    }
    const tag = "_tag" in at && typeof at._tag === "string" ? at._tag : undefined;
    const message = "message" in at && typeof at.message === "string" ? at.message.trim() : "";
    const text = message || tag || String(at);
    if (!parts.some((part) => part.includes(text))) parts.push(text);
    at = "cause" in at ? at.cause : undefined;
  }
  return parts.join(": ");
}

export const MachineState = Schema.Struct({
  /** The highest 1-minute load average read through the run; none on Windows. */
  load1: Schema.NullOr(Schema.Number),
  /** Cores other node, Toolspell and agent processes kept busy over the run; Linux only. */
  otherCpuCores: Schema.NullOr(Schema.Number),
  minutes: Schema.Number,
});
export type MachineState = typeof MachineState.Type;

/** CPU seconds spent between two reads keyed by pid and start time; a process that exited is lost. */
export function competingBetween(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
) {
  return [...after].reduce((total, [key, seconds]) => total + seconds - (before.get(key) ?? 0), 0);
}

/**
 * A run is loaded when other processes kept this share of the cores busy, or, where that is
 * unknown, when the 1-minute load passed this much per CPU.
 */
const HEAVY_LOAD_PER_CPU = 0.75;
const HEAVY_OTHER_CPU_SHARE = 0.25;

const Window = Schema.Struct({
  cpuPct: Schema.Number,
  /** Null on Windows, which reports no context switches through getrusage. */
  wakeupsPerSec: Schema.NullOr(Schema.Number),
  rssPeakMB: Schema.Number,
  rssMB: Schema.Number,
  heapAfterGcMB: Schema.Number,
  /** Event-loop delay past the 10 ms sampling interval, from a histogram inside the server. */
  loopDelayP50Ms: Schema.Number,
  loopDelayP99Ms: Schema.Number,
  loopDelayMaxMs: Schema.Number,
  /** Delay samples taken; each can wake an idle loop, so they sit inside `wakeupsPerSec`. */
  loopSamples: Schema.Number,
  gcCount: Schema.Number,
  gcPauseMs: Schema.Number,
});
export type Window = typeof Window.Type;
const Spread = Schema.Struct({ median: Schema.Number, p90: Schema.Number });

/** One job seen by a client subscribed to its workspace, from the dispatch. */
const JobLatency = Schema.Struct({
  /** Until `commands.dispatch` answered. */
  dispatchMs: Spread,
  /** Until the client saw `job.started`. */
  toStartedMs: Spread,
  /** Until the client saw the first progress frame. */
  toProgressMs: Spread,
  /** Until the client saw `job.succeeded`. */
  toDoneMs: Spread,
});
export type JobLatency = typeof JobLatency.Type;

const Reconnect = Schema.Struct({
  clients: Schema.Number,
  workspacesPerClient: Schema.Number,
  /** Drop to every subscription delivering its snapshot again. */
  resubscribedMs: Schema.Number,
  loopDelayP99Ms: Schema.Number,
  loopDelayMaxMs: Schema.Number,
});

/**
 * `jobsPerMin` counts every job that finished inside the window. The latencies take only jobs
 * both dispatched and finished inside it, and are null when the window held no such job.
 */
const WorkingPoint = Schema.Struct({
  ...Window.fields,
  /** Jobs finished inside the window, per minute; higher is better. */
  jobsPerMin: Schema.Number,
  toStartedMs: Schema.NullOr(Spread),
  /** The runner's last progress frame to the client seeing `job.succeeded`: server time only. */
  doneLagMs: Schema.NullOr(Spread),
  /** Dispatch to the client seeing `job.succeeded`, queueing behind the worker included. */
  jobMs: Schema.NullOr(Spread),
});
export type WorkingPoint = typeof WorkingPoint.Type;

/** A working window's throughput and latencies, as `WorkingPoint` defines them. */
export function workingJobs(
  results: ReadonlyArray<{
    readonly dispatchedAt: number;
    readonly doneAt: number;
    readonly toStartedMs: number;
    readonly doneLagMs: number;
    readonly toDoneMs: number;
  }>,
  windowStart: number,
  windowEnd: number,
) {
  const finished = results.filter(({ doneAt }) => doneAt >= windowStart && doneAt <= windowEnd);
  const inside = finished.filter(({ dispatchedAt }) => dispatchedAt >= windowStart);
  const latency = (pick: (result: (typeof inside)[number]) => number) =>
    inside.length === 0 ? null : spread(inside.map(pick));
  return {
    jobsPerMin: round(finished.length / ((windowEnd - windowStart) / 60_000)),
    toStartedMs: latency((result) => result.toStartedMs),
    doneLagMs: latency((result) => result.doneLagMs),
    jobMs: latency((result) => result.toDoneMs),
  };
}

/** One pass over the scenarios. */
export const Measured = Schema.Struct({
  /** What else the machine was doing during the pass; never compared, only warned about. */
  machine: Schema.optional(MachineState),
  startup: Schema.optional(Schema.Struct({ readyMs: Schema.Number })),
  rest: Schema.optional(Window),
  firstJob: Schema.optional(JobLatency),
  quiet: Schema.optional(Window),
  scaling: Schema.optional(
    Schema.Struct({
      heapMBPerWorkspace: Schema.Number,
      rssMBPerWorkspace: Schema.Number,
      cpuPctPerWorkspace: Schema.Number,
      wakeupsPerWorkspace: Schema.NullOr(Schema.Number),
      /** Each point as [workspaces, cpuPct, wakeupsPerSec, rssMB, heapAfterGcMB]; not compared. */
      points: Schema.Array(Schema.Array(Schema.NullOr(Schema.Number))),
    }),
  ),
  /** One web-like client holding the workspace list and N workspaces' jobs and progress. */
  clients: Schema.optional(
    Schema.Struct({
      /** The idle window by subscribed workspace count. */
      attached: Schema.Record(Schema.String, Window),
      /** A user's few devices drop and reconnect at once. */
      reconnect: Schema.optional(Reconnect),
      /** With --stress: many clients holding one workspace each drop and reconnect at once. */
      storm: Schema.optional(Reconnect),
    }),
  ),
  /** N workspaces each running jobs back to back, one client subscribed to all of them. */
  working: Schema.optional(
    Schema.Struct({
      active: Schema.Record(Schema.String, WorkingPoint),
      heapMBPerWorkspace: Schema.Number,
      rssMBPerWorkspace: Schema.Number,
      cpuPctPerWorkspace: Schema.Number,
      loopDelayP99MsPerWorkspace: Schema.Number,
    }),
  ),
  /** Jobs back to back on one workspace. */
  pipeline: Schema.optional(
    Schema.Struct({
      toStartedMs: Spread,
      doneLagMs: Spread,
      msPerJob: Schema.Number,
      loopDelayP99Ms: Schema.Number,
      loopDelayMaxMs: Schema.Number,
      gcPauseMs: Schema.Number,
    }),
  ),
  soak: Schema.optional(
    Schema.Struct({
      minutes: Schema.Number,
      heapMBPerHour: Schema.Number,
      rssMBPerHour: Schema.Number,
      /** Processes below the server, so runner children that outlive their job show. */
      childProcessesPerHour: Schema.optional(Schema.Number),
    }),
  ),
});
export type Measured = typeof Measured.Type;

const Hotspot = Schema.Struct({ frame: Schema.String, value: Schema.Number });
type Hotspot = typeof Hotspot.Type;
const ProfileSummary = Schema.Struct({
  cpuMs: Schema.Array(Hotspot),
  allocatedMB: Schema.Array(Hotspot),
});
export type ProfileSummary = typeof ProfileSummary.Type;

export const ServerMetrics = Schema.Struct({
  meta: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
  ),
  runs: Schema.Array(Measured),
  /** Top CPU self time (ms) and allocated MB by function, from the last run. */
  profiles: Schema.optional(Schema.Record(Schema.String, ProfileSummary)),
  soakHeapGrowth: Schema.optional(
    Schema.Array(
      Schema.Struct({ constructor: Schema.String, count: Schema.Number, MB: Schema.Number }),
    ),
  ),
  soakRetainerGrowth: Schema.optional(
    Schema.Array(
      Schema.Struct({ path: Schema.String, MB: Schema.Number, retainedMB: Schema.Number }),
    ),
  ),
});
export type ServerMetrics = typeof ServerMetrics.Type;

/** One line per side whose runs shared the machine with heavy load, so its numbers are suspect. */
export function loadWarnings(side: string, metrics: ServerMetrics) {
  const cpus = typeof metrics.meta.cpus === "number" ? metrics.meta.cpus : null;
  if (cpus === null) return [];
  const loaded = metrics.runs.flatMap(({ machine }) =>
    machine &&
    (machine.otherCpuCores === null
      ? (machine.load1 ?? 0) >= cpus * HEAVY_LOAD_PER_CPU
      : machine.otherCpuCores >= cpus * HEAVY_OTHER_CPU_SHARE)
      ? [machine]
      : [],
  );
  if (loaded.length === 0) return [];
  const worstLoad = Math.max(...loaded.map(({ load1 }) => load1 ?? 0));
  const worstOther = Math.max(...loaded.map(({ otherCpuCores }) => otherCpuCores ?? 0));
  return [
    `${side} ran under heavy load in ${loaded.length} of ${metrics.runs.length} runs (load up to ${worstLoad} on ${cpus} CPUs, other processes up to ${worstOther} cores); rerun on a quieter machine before trusting a change`,
  ];
}

/**
 * `--only`, `--workspaces` and `--soak` as run options. Workspace counts must ascend because
 * workspaces stay, so a lower count after a higher one would mislabel its window. A soak alone
 * runs nothing else.
 */
export function parseRunSelection(input: {
  readonly only: string;
  readonly workspaces: string;
  readonly soak: number;
  readonly scenarios: ReadonlyArray<string>;
}):
  | { readonly only: ReadonlyArray<string>; readonly workspaces: ReadonlyArray<number> }
  | { readonly error: string } {
  const only = input.only.split(",").filter(Boolean);
  const unknown = only.filter((name) => !input.scenarios.includes(name));
  if (unknown.length > 0) return { error: `unknown scenario: ${unknown.join(", ")}` };
  const workspaces = input.workspaces
    .split(",")
    .map((count) => (count.trim() === "" ? Number.NaN : Number(count)));
  if (
    workspaces.some(
      (count, index) =>
        !Number.isInteger(count) || count < 0 || count < (workspaces[index - 1] ?? 0),
    )
  ) {
    return { error: "--workspaces takes ascending counts such as 0,5,10,20" };
  }
  if (!Number.isInteger(input.soak) || input.soak < 0)
    return { error: "--soak takes minutes, 0 for none" };
  return { only: input.soak > 0 && only.length === 0 ? ["none"] : only, workspaces };
}

/** Numeric leaves by dotted path, such as `quiet.cpuPct` or `firstJob.toDoneMs.p90`. */
function flatten(measured: Measured): Map<string, number> {
  const values = new Map<string, number>();
  const visit = (value: unknown, path: string) => {
    if (typeof value === "number") values.set(path, value);
    else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, path ? `${path}.${key}` : key);
    }
  };
  visit(measured, "");
  return values;
}

/** Fields that describe a run rather than measure it. */
const isMetric = (metric: string) =>
  !(
    metric === "soak.minutes" ||
    metric.startsWith("machine.") ||
    metric.startsWith("scaling.points") ||
    metric.endsWith("loopSamples") ||
    metric.endsWith(".clients") ||
    metric.endsWith(".workspacesPerClient")
  );

/** Throughput, where a drop is the regression. */
const higherIsBetter = (metric: string) => metric.endsWith("PerMin");

/**
 * How far a metric moves between runs of one commit, and whether it moves little enough to gate
 * on. First match wins. `floor` is the absolute change a metric must clear on top of the relative
 * threshold; `gate: false` metrics are shown, never counted.
 */
interface NoiseRule {
  readonly pattern: RegExp;
  readonly floor: number;
  readonly gate: boolean;
}

const informational = (pattern: RegExp): NoiseRule => ({ pattern, floor: 0, gate: false });

// T3 Code's defaults by metric kind, until `noise` calibrates this machine (`--floors`).
const NOISE_RULES: ReadonlyArray<NoiseRule> = [
  informational(/loopDelayP50Ms$/),
  informational(/^(rest|quiet|clients\.attached\.\d+)\.(loopDelay(P99|Max)Ms|gcCount|gcPauseMs)$/),
  informational(/^(rest|quiet|clients\.attached\.\d+)\.cpuPct$/),
  informational(/^scaling\.(cpuPct|wakeups)PerWorkspace$/),
  informational(/^working\.(cpuPct|loopDelayP99Ms)PerWorkspace$/),
  informational(/^(firstJob|pipeline)\..*\.p90$/),
  { pattern: /^soak\./, floor: 20, gate: true },
  { pattern: /^(scaling|working)\.heapMBPerWorkspace$/, floor: 0.06, gate: true },
  { pattern: /^(scaling|working)\.rssMBPerWorkspace$/, floor: 0.2, gate: true },
  { pattern: /jobsPerMin$/, floor: 4, gate: true },
  { pattern: /^startup\.readyMs$/, floor: 300, gate: true },
  { pattern: /^clients\.(storm|reconnect)\.resubscribedMs$/, floor: 200, gate: true },
  { pattern: /^working\.active\.\d+\.jobMs\./, floor: 500, gate: true },
  { pattern: /Ms\.(median|p90)$/, floor: 50, gate: true },
  { pattern: /^pipeline\.msPerJob$/, floor: 100, gate: true },
  { pattern: /cpuPct$/, floor: 3.5, gate: true },
  { pattern: /^(rest|quiet)\.wakeupsPerSec$/, floor: 12, gate: true },
  { pattern: /wakeupsPerSec$/, floor: 110, gate: true },
  { pattern: /rssPeakMB$/, floor: 16, gate: true },
  { pattern: /rssMB$/, floor: 4, gate: true },
  { pattern: /heapAfterGcMB$/, floor: 1, gate: true },
  { pattern: /loopDelayP99Ms$/, floor: 3, gate: true },
  { pattern: /loopDelayMaxMs$/, floor: 22, gate: true },
  { pattern: /gcPauseMs$/, floor: 55, gate: true },
  { pattern: /gcCount$/, floor: 6, gate: true },
  { pattern: /./, floor: 300, gate: true },
];

/** Per-metric floors from `noise --out`, which `compare` and `ab` take with `--floors`. */
export const Floors = Schema.Struct({
  platform: Schema.String,
  floors: Schema.Record(
    Schema.String,
    Schema.Struct({ floor: Schema.Number, gate: Schema.Boolean }),
  ),
});
export type Floors = typeof Floors.Type;

export function noiseRule(metric: string, floors?: Floors) {
  const calibrated = floors?.floors[metric];
  if (calibrated) return calibrated;
  return NOISE_RULES.find((rule) => rule.pattern.test(metric)) ?? { floor: 0, gate: true };
}

/**
 * Why two files cannot be compared at all: a quick run measures shorter windows than a full one,
 * and a checkout's `.env` changes what its server does, such as logging or exporting telemetry.
 */
export function runMismatch(before: ServerMetrics, after: ServerMetrics) {
  const profile = (metrics: ServerMetrics) => metrics.meta.profile ?? "full";
  if (profile(before) !== profile(after)) {
    return `before is a ${profile(before)} run and after a ${profile(after)} one; compare quick runs only with quick runs`;
  }
  const dotEnv = (metrics: ServerMetrics) => metrics.meta.dotEnv ?? "unrecorded";
  return dotEnv(before) === dotEnv(after)
    ? undefined
    : `the checkouts' .env set different server settings (before: ${dotEnv(before) || "none"}, after: ${dotEnv(after) || "none"}); measure both with the same .env`;
}

/** The scenarios each recorded run option shapes, so a difference in one leaves them out. */
const WORKLOAD = [
  { option: "workspaces", label: "workspaces", scenarios: ["quiet", "scaling", "clients"] },
  { option: "stress", label: "--stress", scenarios: ["clients"] },
  { option: "runs", label: "--runs", scenarios: ["firstJob"] },
  { option: "soakMinutes", label: "--soak", scenarios: ["soak"] },
] as const;

/** The measured scenarios whose workload differs between two files, each with a note. */
function workloadDifferences(
  before: ServerMetrics,
  after: ServerMetrics,
  measured: ReadonlySet<string>,
) {
  const skipped = new Set<string>();
  const warnings: string[] = [];
  for (const { option, label, scenarios } of WORKLOAD) {
    const was = before.meta[option] ?? "unrecorded";
    const is = after.meta[option] ?? "unrecorded";
    const affected = scenarios.filter((scenario) => measured.has(scenario));
    if (was === is || affected.length === 0) continue;
    for (const scenario of affected) skipped.add(scenario);
    const names =
      affected.length > 1
        ? `${affected.slice(0, -1).join(", ")} and ${affected.at(-1)}`
        : affected[0];
    warnings.push(
      `${names}: ${label} was ${was} before and ${is} after, so those metrics are left out`,
    );
  }
  return { skipped, warnings };
}

/** Why A/A files cannot calibrate floors together: they must all come from one platform. */
export function noisePlatformProblem(
  files: ReadonlyArray<readonly [label: string, metrics: ServerMetrics]>,
) {
  const [first] = files;
  const other = files.find(([, metrics]) => first && platformOf(metrics) !== platformOf(first[1]));
  return first === undefined || other === undefined
    ? undefined
    : `${first[0]} is ${platformOf(first[1])} and ${other[0]} ${platformOf(other[1])}; noise floors need one platform`;
}

/** Why a directory is not an A/A pair: its files must record one and the same commit. */
export function noisePairProblem(dir: string, a: ServerMetrics, b: ServerMetrics) {
  const commits = [a.meta.commit, b.meta.commit];
  if (commits.some((commit) => typeof commit !== "string" || commit === "")) {
    return `${dir}: a.json or b.json records no commit, so it cannot be shown to be an A/A run`;
  }
  return commits[0] === commits[1]
    ? undefined
    : `${dir}: a.json is ${commits[0]} and b.json ${commits[1]}; noise floors need one commit against itself`;
}

/** Every metric's values across a file's runs. */
const collect = (metrics: ServerMetrics) => {
  const values = new Map<string, number[]>();
  for (const run of metrics.runs) {
    for (const [metric, value] of flatten(run)) {
      if (isMetric(metric)) values.set(metric, [...(values.get(metric) ?? []), value]);
    }
  }
  return values;
};

const platformOf = (metrics: ServerMetrics) => String(metrics.meta.platform ?? "");

/** Floors measured on another platform say nothing about this one, so they are dropped. */
function usableFloors(files: ReadonlyArray<ServerMetrics>, floors: Floors | undefined) {
  if (floors === undefined) return { floors: undefined, warnings: [] };
  const other = files.map(platformOf).find((platform) => platform !== floors.platform);
  return other === undefined
    ? { floors, warnings: [] }
    : {
        floors: undefined,
        warnings: [
          `the floors come from ${floors.platform} and a file from ${other}, so the default floors apply`,
        ],
      };
}

export function compareMetrics(
  before: ServerMetrics,
  after: ServerMetrics,
  threshold = 10,
  calibration?: Floors,
) {
  const { floors, warnings: floorWarnings } = usableFloors([before, after], calibration);
  const scenarioOf = (metric: string) => metric.split(".")[0]!;
  const all = [collect(before), collect(after)] as const;
  const workload = workloadDifferences(
    before,
    after,
    new Set(all.flatMap((values) => [...values.keys()].map(scenarioOf))),
  );
  const [a, b] = all.map(
    (values) =>
      new Map([...values].filter(([metric]) => !workload.skipped.has(scenarioOf(metric)))),
  ) as [Map<string, number[]>, Map<string, number[]>];
  const lines = [
    "### Server metrics (lower is better, except throughput per minute)",
    "",
    `before \`${before.meta.commit}\` (${before.runs.length} runs), after \`${after.meta.commit}\` (${after.runs.length} runs), ${after.meta.platform}`,
    "",
    "| metric | before | after | change | 95% interval | |",
    "| :-- | --: | --: | --: | --: | :-- |",
  ];
  const regressed: string[] = [];
  const improved: string[] = [];
  const noisy: string[] = [];
  let compared = 0;
  for (const metric of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(metric);
    const y = b.get(metric);
    if (!x || !y) {
      lines.push(`| ${metric} | ${x ? median(x) : "–"} | ${y ? median(y) : "–"} | n/a | | |`);
      continue;
    }
    compared++;
    const mx = median(x);
    const my = median(y);
    const rule = noiseRule(metric, floors);
    const limit = Math.max(rule.floor, (Math.abs(mx) * threshold) / 100);
    // Runs are the independent samples; with one a side there is no interval, only the change.
    const repeated = x.length > 1 && y.length > 1;
    const [low, high] = repeated ? bootstrapMedianDifference(x, y) : [my - mx, my - mx];
    const up = low > limit ? "worse" : high < -limit ? "better" : "";
    const moved = higherIsBetter(metric) ? { worse: "better", better: "worse", "": "" }[up] : up;
    if (moved && !rule.gate) noisy.push(metric);
    else if (moved === "worse") regressed.push(metric);
    else if (moved === "better") improved.push(metric);
    const verdict = rule.gate ? moved : moved ? `${moved} (noisy, not gated)` : "noisy";
    const percent = mx === 0 ? (my === 0 ? 0 : Infinity) : ((my - mx) / Math.abs(mx)) * 100;
    const shown = Number.isFinite(percent)
      ? `${percent > 0 ? "+" : ""}${Math.round(percent)}%`
      : "new";
    const interval = repeated ? `${round(low, 2)} to ${round(high, 2)}` : "";
    lines.push(
      `| ${metric} | ${round(mx, 2)} | ${round(my, 2)} | ${shown} | ${interval} | ${verdict} |`,
    );
  }
  const platforms = new Set([platformOf(before), platformOf(after)]);
  const warnings = [
    ...(platforms.size > 1
      ? [`before and after come from ${[...platforms].join(" and ")}, so they compare little`]
      : []),
    ...workload.warnings,
    ...floorWarnings,
    ...loadWarnings("before", before),
    ...loadWarnings("after", after),
  ];
  return { table: lines.join("\n"), regressed, improved, noisy, compared, warnings };
}

/** Two significant digits, rounded up, so a derived floor never sits under what was seen. */
const ceilSignificant = (value: number) => {
  if (value <= 0) return 0;
  const step = 10 ** (Math.floor(Math.log10(value)) - 1);
  return round(Math.ceil(value / step) * step, 6);
};

/** An A/A interval wider than this share of a metric's median makes it too noisy to gate on. */
const NOISY_SHARE = 0.5;

/**
 * Each metric's A/A spread as `compare` sees it: the 95% interval of the median difference. The
 * floor (half the widest half-width, or the largest A/A median difference if larger) is how far an
 * A/A interval must miss zero to flag. It is an estimate, not a bound.
 */
export function noiseReport(pairs: ReadonlyArray<readonly [ServerMetrics, ServerMetrics]>) {
  const found = new Map<string, { medians: number[]; halfWidth: number; aaDifference: number }>();
  for (const [before, after] of pairs) {
    const a = collect(before);
    const b = collect(after);
    for (const [metric, x] of a) {
      const y = b.get(metric);
      if (!y) continue;
      const [low, high] =
        x.length > 1 && y.length > 1
          ? bootstrapMedianDifference(x, y)
          : [median(y) - median(x), median(y) - median(x)];
      const entry = found.get(metric) ?? { medians: [], halfWidth: 0, aaDifference: 0 };
      entry.medians.push(median([...x, ...y]));
      entry.halfWidth = Math.max(entry.halfWidth, (high - low) / 2);
      entry.aaDifference = Math.max(entry.aaDifference, Math.abs(median(y) - median(x)));
      found.set(metric, entry);
    }
  }
  const rows = [...found]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([metric, entry]) => {
      const middle = median(entry.medians);
      return {
        metric,
        median: round(middle, 2),
        halfWidth: round(entry.halfWidth, 2),
        aaDifference: round(entry.aaDifference, 2),
        defaultFloor: noiseRule(metric).floor,
        floor: ceilSignificant(Math.max(entry.halfWidth / 2, entry.aaDifference)),
        gate: entry.halfWidth === 0 || entry.halfWidth <= Math.abs(middle) * NOISY_SHARE,
      };
    });
  const floors: Floors = {
    platform: pairs[0] ? platformOf(pairs[0][0]) : "",
    floors: Object.fromEntries(
      rows.map((row) => [row.metric, { floor: row.floor, gate: row.gate }]),
    ),
  };
  const table = [
    "| metric | median | ± A/A interval | A/A diff | default floor | calibrated floor | gate |",
    "| :-- | --: | --: | --: | --: | --: | :-: |",
    ...rows.map(
      (row) =>
        `| ${row.metric} | ${row.median} | ${row.halfWidth} | ${row.aaDifference} | ${row.defaultFloor} | ${row.floor}${row.floor > row.defaultFloor ? " ⚠" : ""} | ${row.gate ? "yes" : "no"} |`,
    ),
  ].join("\n");
  return { rows, floors, table };
}

const CallFrame = Schema.Struct({
  functionName: Schema.String,
  url: Schema.String,
  lineNumber: Schema.Number,
});
type CallFrame = typeof CallFrame.Type;
export const CpuProfile = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({ callFrame: CallFrame, hitCount: Schema.optional(Schema.Number) }),
  ),
  samples: Schema.optional(Schema.Array(Schema.Number)),
  startTime: Schema.Number,
  endTime: Schema.Number,
});
interface HeapProfileNode {
  readonly callFrame: CallFrame;
  readonly selfSize: number;
  readonly children: ReadonlyArray<HeapProfileNode>;
}
const HeapProfileNode: Schema.Codec<HeapProfileNode> = Schema.Struct({
  callFrame: CallFrame,
  selfSize: Schema.Number,
  children: Schema.Array(Schema.suspend(() => HeapProfileNode)),
});
export const HeapProfile = Schema.Struct({ head: HeapProfileNode });

const shortUrl = (url: string) =>
  url
    .replace(/^file:\/\//, "")
    .split(/[\\/]/)
    .slice(-3)
    .join("/");
const frameName = (frame: CallFrame) =>
  `${frame.functionName || "(anonymous)"} ${frame.url ? `${shortUrl(frame.url)}:${frame.lineNumber + 1}` : ""}`.trim();
const top = (totals: Map<string, number>, digits: number): Hotspot[] =>
  [...totals]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([frame, value]) => ({ frame, value: round(value, digits) }));

/** Top CPU self time in ms and allocated MB, by function. */
export function summarizeProfiles(
  cpu: typeof CpuProfile.Type,
  heap: typeof HeapProfile.Type,
): ProfileSummary {
  const perSampleMs = (cpu.endTime - cpu.startTime) / 1_000 / Math.max(1, cpu.samples?.length ?? 1);
  const cpuTotals = new Map<string, number>();
  for (const node of cpu.nodes) {
    if (!node.hitCount || node.callFrame.functionName === "(idle)") continue;
    const name = frameName(node.callFrame);
    cpuTotals.set(name, (cpuTotals.get(name) ?? 0) + node.hitCount * perSampleMs);
  }
  const allocations = new Map<string, number>();
  const visit = (node: HeapProfileNode) => {
    const name = frameName(node.callFrame);
    allocations.set(name, (allocations.get(name) ?? 0) + node.selfSize / 1e6);
    for (const child of node.children) visit(child);
  };
  visit(heap.head);
  return { cpuMs: top(cpuTotals, 0), allocatedMB: top(allocations, 1) };
}
