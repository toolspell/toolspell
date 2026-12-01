#!/usr/bin/env node
// Adapted from T3 Code (MIT): scripts/metrics/server/server-metrics.ts.
// Measures a checkout's server process (CPU, wakeups, memory, event-loop delay, job latency)
// with its fake runner, driven over the same authenticated WebSocket RPC as every client.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  AuthWebSocketTicketResult,
  type ClientCommand,
  CommandId,
  type EventEnvelope,
  JobId,
  type JobProgressUpdate,
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  ToolspellRpcs,
  WorkspaceId,
  WS_PATH,
  WS_TICKET_QUERY_PARAM,
} from "@toolspell/contracts";
import { SETTING_NAMES } from "@toolspell/shared/config";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Net from "@toolspell/shared/Net";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import {
  heapByConstructor,
  heapGrowth,
  heapRetainers,
  HeapSnapshot,
  retainerGrowth,
} from "./heap.ts";
import {
  compareMetrics,
  CpuProfile,
  describeFailure,
  Floors,
  HeapProfile,
  loadWarnings,
  type Measured,
  noisePairProblem,
  noisePlatformProblem,
  noiseReport,
  parseRunSelection,
  type ProfileSummary,
  round,
  runMismatch,
  ServerMetrics,
  slope,
  spread,
  summarizeProfiles,
  type Window,
  workingJobs,
  type WorkingPoint,
} from "./report.ts";
import {
  descendantsOf,
  machineLoad,
  MetricsError,
  nowMs,
  output,
  runAbRounds,
  sampleProcess,
  watchMachine,
} from "./run.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
/**
 * How long each scenario measures. `quick` keeps every scenario but shortens its windows, for a
 * per-PR or nightly check; its numbers compare only with other quick runs.
 */
const PROFILES = {
  full: {
    /** Idle time before a quiet window, so startup and setup work has drained. */
    settleSeconds: 15,
    windowSeconds: 30,
    profileSeconds: 20,
    firstJobRuns: 5,
    pipelineJobs: 30,
    /** Workspaces running jobs at once in each window of the working scenario. */
    workingWorkspaces: [5, 10, 20],
    workingWarmupSeconds: 10,
    workingSeconds: 30,
    workspaces: "0,5,10,20",
    runs: 5,
  },
  quick: {
    settleSeconds: 5,
    windowSeconds: 10,
    profileSeconds: 5,
    firstJobRuns: 3,
    pipelineJobs: 10,
    workingWorkspaces: [5, 20],
    workingWarmupSeconds: 5,
    workingSeconds: 15,
    workspaces: "0,10",
    runs: 3,
  },
} as const;
type Profile = (typeof PROFILES)[keyof typeof PROFILES];
/** Finished jobs each seeded workspace holds, so snapshots carry history. */
const SEED_JOBS = 2;
/** A user's devices: clients that drop and reconnect at once, each holding this many workspaces. */
const RECONNECT_CLIENTS = 3;
const RECONNECT_WORKSPACES = 10;
/** Clients that drop and reconnect at once in the opt-in storm, each holding one workspace. */
const STORM_CLIENTS = 20;
/** Workspaces the soak keeps subscribed; every few jobs the oldest is replaced. */
const SOAK_WORKSPACES = 10;
const SOAK_JOB_SECONDS = 5;
const SOAK_CHURN_JOBS = 12;
/** Event-loop delay sampling interval; each sample wakes the loop once. */
const LOOP_RESOLUTION_MS = 10;
const JOB_TIMEOUT = Duration.seconds(120);
/** How long an inspector command may go unanswered; heap snapshots and profiles take longer. */
const CDP_TIMEOUT = Duration.seconds(30);
const CDP_DUMP_TIMEOUT = Duration.minutes(5);
const LoopStats = Schema.Struct({
  p50: Schema.Number,
  p99: Schema.Number,
  max: Schema.Number,
  samples: Schema.Number,
  gcCount: Schema.Number,
  gcMs: Schema.Number,
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const encodeMetrics = Schema.encodeEffect(Schema.fromJsonString(ServerMetrics, { space: 2 }));
const encodeFloors = Schema.encodeEffect(Schema.fromJsonString(Floors, { space: 2 }));

/** A Chrome DevTools Protocol session on the server's inspector. */
const inspect = Effect.fn("serverMetrics.inspect")(function* (url: string) {
  const socket = yield* Socket.makeWebSocket(url);
  const pending = new Map<
    number,
    { method: string; answer: Deferred.Deferred<unknown, MetricsError> }
  >();
  const chunks: string[] = [];
  let nextId = 0;
  let closed = false;
  const decodeMessage = decodeJson(
    Schema.Struct({
      id: Schema.optional(Schema.Number),
      result: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.Struct({ message: Schema.String })),
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Struct({ chunk: Schema.optional(Schema.String) })),
    }),
  );
  const text = new TextDecoder();
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  yield* reader.pull.pipe(
    Effect.flatMap((frames) =>
      Effect.forEach(frames, (frame) =>
        decodeMessage(typeof frame === "string" ? frame : text.decode(frame)).pipe(
          Effect.flatMap((message) => {
            if (message.id !== undefined) {
              const waiting = pending.get(message.id);
              pending.delete(message.id);
              if (!waiting) return Effect.void;
              return message.error
                ? Deferred.fail(
                    waiting.answer,
                    new MetricsError({ message: `${waiting.method}: ${message.error.message}` }),
                  )
                : Deferred.succeed(waiting.answer, message.result);
            }
            if (message.method === "HeapProfiler.addHeapSnapshotChunk") {
              chunks.push(message.params?.chunk ?? "");
            }
            return Effect.void;
          }),
          Effect.ignore,
        ),
      ),
    ),
    Effect.forever,
    Effect.ignore,
    // A closed connection answers nothing, so every waiting call fails instead of hanging.
    Effect.ensuring(
      Effect.suspend(() => {
        closed = true;
        const waiting = [...pending.values()];
        pending.clear();
        return Effect.forEach(waiting, ({ method, answer }) =>
          Deferred.fail(answer, new MetricsError({ message: `${method}: the inspector closed` })),
        );
      }),
    ),
    Effect.forkScoped,
  );
  const send = Effect.fn("serverMetrics.cdp")(function* (
    method: string,
    params: object = {},
    timeout: Duration.Duration = CDP_TIMEOUT,
  ) {
    if (closed) return yield* new MetricsError({ message: `${method}: the inspector closed` });
    const id = ++nextId;
    const answer = yield* Deferred.make<unknown, MetricsError>();
    pending.set(id, { method, answer });
    return yield* writer.write(encodeJson({ id, method, params })).pipe(
      Effect.mapError(
        (cause) => new MetricsError({ message: `${method}: ${describeFailure(cause)}` }),
      ),
      Effect.andThen(Deferred.await(answer)),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          new MetricsError({
            message: `${method}: no answer within ${Duration.format(timeout)}`,
          }),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(id))),
    );
  });
  const decodeHeapUsage = Schema.decodeUnknownEffect(Schema.Struct({ usedSize: Schema.Number }));
  const decodeEvaluated = Schema.decodeUnknownEffect(
    Schema.Struct({ result: Schema.Struct({ value: Schema.Number }) }),
  );
  const decodeLoop = Schema.decodeUnknownEffect(
    Schema.Struct({ result: Schema.Struct({ value: Schema.fromJsonString(LoopStats) }) }),
  );
  // The reply's `profile` is what DevTools opens, so it is kept whole for `--out`.
  const decodeProfileReply = Schema.decodeUnknownEffect(Schema.Struct({ profile: Schema.Unknown }));
  const decodeHeapProfile = Schema.decodeUnknownEffect(HeapProfile);
  const decodeCpuProfile = Schema.decodeUnknownEffect(CpuProfile);
  return {
    // getrusage keeps the switches of threads that already exited, unlike per-thread counters.
    contextSwitches: send("Runtime.evaluate", {
      expression:
        "(() => { const u = process.resourceUsage(); return u.voluntaryContextSwitches + u.involuntaryContextSwitches; })()",
      returnByValue: true,
    }).pipe(
      Effect.flatMap(decodeEvaluated),
      Effect.map(({ result }) => result.value),
    ),
    // One histogram and GC observer live in the server; a window resets them and reads them back.
    // Node delivers GC entries to observers from a later setImmediate, which takeRecords() cannot
    // reach, so each boundary first lets two turns pass and the pending entries land on its side.
    loopStart: send("Runtime.evaluate", {
      awaitPromise: true,
      expression: `(async () => {
        const bench = (globalThis.__toolspellServerMetrics ??= (() => {
          const { monitorEventLoopDelay, PerformanceObserver } = process.getBuiltinModule("node:perf_hooks");
          const state = { delay: monitorEventLoopDelay({ resolution: ${LOOP_RESOLUTION_MS} }), gcCount: 0, gcMs: 0 };
          state.count = (entries) => {
            for (const entry of entries) { state.gcCount++; state.gcMs += entry.duration; }
          };
          state.gc = new PerformanceObserver((list) => state.count(list.getEntries()));
          state.gc.observe({ entryTypes: ["gc"] });
          return state;
        })());
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        bench.gc.takeRecords();
        bench.delay.reset();
        bench.delay.enable();
        bench.gcCount = 0;
        bench.gcMs = 0;
      })()`,
    }).pipe(Effect.asVoid),
    loopRead: send("Runtime.evaluate", {
      awaitPromise: true,
      expression: `(async () => {
        const bench = globalThis.__toolspellServerMetrics;
        bench.delay.disable();
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        bench.count(bench.gc.takeRecords());
        const ms = (ns) => Math.max(0, ns / 1e6 - ${LOOP_RESOLUTION_MS});
        return JSON.stringify({
          p50: ms(bench.delay.percentile(50)),
          p99: ms(bench.delay.percentile(99)),
          max: ms(bench.delay.max),
          samples: bench.delay.count,
          gcCount: bench.gcCount,
          gcMs: bench.gcMs,
        });
      })()`,
      returnByValue: true,
    }).pipe(
      Effect.flatMap(decodeLoop),
      Effect.map(({ result }) => result.value),
    ),
    heapAfterGc: Effect.gen(function* () {
      yield* send("HeapProfiler.collectGarbage");
      yield* send("HeapProfiler.collectGarbage");
      return (yield* decodeHeapUsage(yield* send("Runtime.getHeapUsage"))).usedSize;
    }),
    profile: Effect.fn("serverMetrics.profile")(function* (seconds: number) {
      yield* send("Profiler.enable");
      yield* send("Profiler.setSamplingInterval", { interval: 1_000 });
      yield* send("Profiler.start");
      yield* send("HeapProfiler.startSampling", {
        samplingInterval: 32_768,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      yield* Effect.sleep(Duration.seconds(seconds));
      const heap = (yield* decodeProfileReply(
        yield* send("HeapProfiler.stopSampling", {}, CDP_DUMP_TIMEOUT),
      )).profile;
      const cpu = (yield* decodeProfileReply(yield* send("Profiler.stop", {}, CDP_DUMP_TIMEOUT)))
        .profile;
      yield* send("Profiler.disable");
      return {
        summary: summarizeProfiles(yield* decodeCpuProfile(cpu), yield* decodeHeapProfile(heap)),
        raw: { cpu, heap },
      };
    }),
    snapshot: Effect.gen(function* () {
      chunks.length = 0;
      yield* send("HeapProfiler.takeHeapSnapshot", { reportProgress: false }, CDP_DUMP_TIMEOUT);
      const json = chunks.join("");
      chunks.length = 0;
      const snapshot = yield* decodeJson(HeapSnapshot)(json);
      return { byConstructor: heapByConstructor(snapshot), retainers: heapRetainers(snapshot) };
    }),
  };
});

interface Environment {
  /** The run's temp directory, outside every checkout and every real home. */
  readonly home: string;
  readonly serverDir: string;
}

/** Settings that would point a measured server at another home, port or origin. */
const isToolspellSetting = (name: string) =>
  name.startsWith("TOOLSPELL_") || name === "NODE_OPTIONS";

/** A fresh server on its own home, signed in as a device would be, stopped with the scope. */
const startServer = Effect.fn("serverMetrics.startServer")(function* (
  environment: Environment,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const net = yield* Net.NetService;
  const platform = yield* HostProcess.Platform;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  const directory = yield* fs.makeTempDirectory({
    directory: environment.home,
    prefix: `${name}-`,
  });
  const env = Object.fromEntries(
    Object.entries(hostEnvironment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !isToolspellSetting(entry[0]),
    ),
  );
  const port = yield* net.reserveLoopbackPort("127.0.0.1");
  const origin = `http://127.0.0.1:${port}`;
  const started = yield* nowMs;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [
        "--inspect=127.0.0.1:0",
        "src/bin.ts",
        "--home-dir",
        path.join(directory, "home"),
        "--port",
        `${port}`,
        "--host",
        "127.0.0.1",
      ],
      {
        cwd: environment.serverDir,
        env,
        extendEnv: false,
        // A server that ignores SIGTERM still stops, so cleanup always reaches the temp dir.
        forceKillAfter: Duration.seconds(10),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    ),
  );
  const pid = Number(child.pid);
  const log = yield* Ref.make("");
  const pairingToken = yield* Deferred.make<string>();
  const keep = (stream: Stream.Stream<Uint8Array, unknown>) =>
    stream.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Ref.update(log, (text) => `${text}${line}\n`.slice(-8_000)).pipe(
          Effect.andThen(() => {
            const token = /^pairingUrl: \S*#token=(\S+)$/.exec(line)?.[1];
            return token === undefined ? Effect.void : Deferred.succeed(pairingToken, token);
          }),
        ),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
  yield* keep(child.stdout);
  yield* keep(child.stderr);
  const failWithLog = (message: string) =>
    Effect.flatMap(Ref.get(log), (text) => new MetricsError({ message: `${message}:\n${text}` }));

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const spawned = yield* descendantsOf(pid).pipe(Effect.orElseSucceed(() => []));
      if (platform === "win32") yield* output("taskkill", ["/PID", `${pid}`, "/T", "/F"]);
      else
        yield* child
          .kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(10) })
          .pipe(Effect.timeout(Duration.seconds(15)), Effect.ignore);
      yield* child.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
      if (spawned.length > 0) yield* output("kill", ["-9", ...spawned.map(String)]);
      // Windows keeps a file locked for a moment after its process exits.
      yield* fs
        .remove(directory, { recursive: true })
        .pipe(Effect.retry({ schedule: Schedule.spaced(Duration.millis(500)), times: 20 }));
    }).pipe(Effect.ignore),
  );

  // The server answers 503 while it migrates; only a 200 means it serves.
  const readyMs = yield* http.get(`${origin}/health`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.timeout(Duration.seconds(1)),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(50)), times: 1_200 }),
    Effect.andThen(nowMs),
    Effect.map((now) => Math.round(now - started)),
    Effect.catch(() => failWithLog("the server never answered /health")),
  );
  const token = yield* Deferred.await(pairingToken).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(30),
      orElse: () => failWithLog("the server printed no pairingUrl"),
    }),
  );
  const exchanged = yield* http
    .execute(
      HttpClientRequest.post(`${origin}/oauth/token`).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: token,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
          client_label: "server-metrics",
        }),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthAccessTokenResult)),
      Effect.mapError(
        (cause) =>
          new MetricsError({ message: `the token exchange failed: ${describeFailure(cause)}` }),
      ),
    );
  const accessToken = exchanged.access_token;

  const inspectorUrl = /ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/.exec(yield* Ref.get(log))?.[0];
  if (!inspectorUrl) return yield* new MetricsError({ message: "no inspector URL on stderr" });
  const devtools = yield* inspect(inspectorUrl);

  // Spawning PowerShell for each sample costs a few hundred ms of the machine's CPU.
  const sampleEvery = Duration.millis(platform === "win32" ? 5_000 : 1_000);
  const measure = Effect.fn("serverMetrics.measure")(function* (seconds: number) {
    // Windows reports no context switches through getrusage, so wakeups are unknown there.
    const countSwitches = platform === "win32" ? Effect.succeed(null) : devtools.contextSwitches;
    // A probe can take seconds (CIM on Windows), so each read is timed at its midpoint.
    const timed = Effect.fn("serverMetrics.timedRead")(function* <A, E, R>(
      read: Effect.Effect<A, E, R>,
    ) {
      const before = yield* nowMs;
      const value = yield* read;
      return { value, at: (before + (yield* nowMs)) / 2 };
    });
    yield* devtools.loopStart;
    const firstSwitches = yield* timed(countSwitches);
    const firstSample = yield* timed(sampleProcess(pid));
    const first = firstSample.value;
    const start = firstSample.at;
    let rssPeak = first.rss;
    while ((yield* nowMs) - start < seconds * 1_000) {
      yield* Effect.sleep(sampleEvery);
      rssPeak = Math.max(rssPeak, (yield* sampleProcess(pid)).rss);
    }
    const lastSample = yield* timed(sampleProcess(pid));
    const last = lastSample.value;
    const cpuElapsed = (lastSample.at - start) / 1_000;
    const lastSwitches = yield* timed(countSwitches);
    // Read before the forced GC below, which would count as a pause.
    const loop = yield* devtools.loopRead;
    const switchesElapsed = (lastSwitches.at - firstSwitches.at) / 1_000;
    const switches =
      firstSwitches.value === null || lastSwitches.value === null
        ? null
        : Math.max(0, lastSwitches.value - firstSwitches.value);
    const heap = yield* devtools.heapAfterGc;
    const window: Window = {
      cpuPct: round(((last.cpuSeconds - first.cpuSeconds) / cpuElapsed) * 100),
      wakeupsPerSec: switches === null ? null : round(switches / switchesElapsed),
      rssPeakMB: Math.round(Math.max(rssPeak, last.rss) / 1e6),
      rssMB: Math.round((yield* sampleProcess(pid)).rss / 1e6),
      heapAfterGcMB: round(heap / 1e6),
      loopDelayP50Ms: round(loop.p50),
      loopDelayP99Ms: round(loop.p99),
      loopDelayMaxMs: round(loop.max),
      loopSamples: loop.samples,
      gcCount: loop.gcCount,
      gcPauseMs: round(loop.gcMs),
    };
    return window;
  });

  return {
    readyMs,
    pid,
    origin,
    accessToken,
    measure,
    profile: devtools.profile,
    snapshot: devtools.snapshot,
    loopStart: devtools.loopStart,
    loopRead: devtools.loopRead,
  };
});

type Server = Effect.Success<ReturnType<typeof startServer>>;

const makeClient = RpcClient.make(ToolspellRpcs, { flatten: true });

/** When a client saw each milestone of a job, on the monotonic clock. */
interface JobSeen {
  readonly started: Deferred.Deferred<number>;
  readonly progress: Deferred.Deferred<number>;
  readonly done: Deferred.Deferred<number, MetricsError>;
  lastProgressAt: number | undefined;
}

/**
 * Attaches a web-like client: the workspace list, and each workspace's jobs and progress. Every
 * job event and progress frame it sees is stamped, so a scenario can time its own jobs.
 */
const attachClient = Effect.fn("serverMetrics.attachClient")(function* (
  server: Server,
  workspaceIds: ReadonlyArray<WorkspaceId>,
) {
  const http = yield* HttpClient.HttpClient;
  const { ticket } = yield* http
    .execute(
      HttpClientRequest.post(`${server.origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(server.accessToken),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthWebSocketTicketResult)),
      Effect.timeoutOrElse({
        duration: Duration.seconds(15),
        orElse: () => new MetricsError({ message: "the WebSocket ticket never arrived" }),
      }),
    );
  const url = `${server.origin.replace(/^http/, "ws")}${WS_PATH}?${PROTOCOL_QUERY_PARAM}=${PROTOCOL_VERSION}&${WS_TICKET_QUERY_PARAM}=${encodeURIComponent(Redacted.value(ticket))}`;
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(url)),
      Layer.provide(RpcSerialization.layerJson),
    ),
  );
  const client = yield* makeClient.pipe(Effect.provideContext(protocol));
  const jobs = new Map<string, JobSeen>();
  const track = Effect.fn("serverMetrics.track")(function* (jobId: string) {
    const seen: JobSeen = {
      started: yield* Deferred.make<number>(),
      progress: yield* Deferred.make<number>(),
      done: yield* Deferred.make<number, MetricsError>(),
      lastProgressAt: undefined,
    };
    jobs.set(jobId, seen);
    return seen;
  });
  const onEvents = Effect.fn("serverMetrics.onEvents")(function* (
    events: ReadonlyArray<EventEnvelope | undefined>,
  ) {
    const at = yield* nowMs;
    for (const envelope of events) {
      const event = envelope?.event;
      if (event === undefined || !("jobId" in event)) continue;
      const seen = jobs.get(event.jobId);
      if (seen === undefined) continue;
      if (event.type === "job.started") yield* Deferred.succeed(seen.started, at);
      else if (event.type === "job.succeeded") yield* Deferred.succeed(seen.done, at);
      else if (event.type === "job.failed" || event.type === "job.cancelled")
        yield* Deferred.fail(
          seen.done,
          new MetricsError({ message: `job ${event.jobId} ended as ${event.type}` }),
        );
    }
  });
  const onProgress = Effect.fn("serverMetrics.onProgress")(function* (
    updates: ReadonlyArray<JobProgressUpdate | undefined>,
  ) {
    const at = yield* nowMs;
    for (const update of updates) {
      const seen = update && jobs.get(update.jobId);
      if (!seen) continue;
      seen.lastProgressAt = at;
      yield* Deferred.succeed(seen.progress, at);
    }
  });
  // A subscription that fails or ends leaves the window measuring less than a client costs, so
  // the first such loss is kept for `healthy` to report.
  const lost = yield* Ref.make<string | undefined>(undefined);
  const waits: Array<Effect.Effect<void, MetricsError>> = [];
  /** Follows a stream; one that `synchronizes` must deliver its first item before attach returns. */
  const follow = Effect.fn("serverMetrics.follow")(function* <A, E, R>(
    name: string,
    stream: Stream.Stream<A, E, R>,
    onItem: (item: A) => Effect.Effect<void>,
    synchronizes: boolean,
  ) {
    const synchronized = yield* Deferred.make<void, MetricsError>();
    const lose = (message: string) =>
      Ref.update(lost, (first) => first ?? message).pipe(
        Effect.andThen(Deferred.fail(synchronized, new MetricsError({ message }))),
      );
    yield* stream.pipe(
      Stream.runForEach((item) =>
        onItem(item).pipe(Effect.andThen(Deferred.succeed(synchronized, undefined))),
      ),
      Effect.andThen(lose(`the ${name} subscription ended`)),
      Effect.catchCause((cause) =>
        lose(`the ${name} subscription failed: ${describeFailure(Cause.squash(cause))}`),
      ),
      Effect.forkScoped,
    );
    if (synchronizes) waits.push(Deferred.await(synchronized));
  });
  yield* follow(
    "workspaces",
    client("workspaces.subscribe", {}),
    (item) => (item.type === "events" ? onEvents(item.events) : Effect.void),
    true,
  );
  for (const workspaceId of workspaceIds) {
    // Progress first: it sends nothing until a job reports, so the jobs snapshot after it shows
    // the server took both.
    yield* follow(
      `progress ${workspaceId}`,
      client("jobs.subscribeProgress", { workspaceId }),
      (item) => onProgress(item.updates),
      false,
    );
    yield* follow(
      `jobs ${workspaceId}`,
      client("jobs.subscribe", { workspaceId }),
      (item) => (item.type === "events" ? onEvents(item.events) : Effect.void),
      true,
    );
  }
  yield* Effect.all(waits, { concurrency: "unbounded", discard: true }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () => new MetricsError({ message: "a subscription never sent its snapshot" }),
    }),
  );
  const dispatch = (command: ClientCommand) =>
    client("commands.dispatch", command).pipe(
      Effect.mapError(
        (cause) =>
          new MetricsError({ message: `${command.type} failed: ${describeFailure(cause)}` }),
      ),
    );
  return {
    createWorkspace: (workspaceId: WorkspaceId) =>
      dispatch({
        type: "workspace.create",
        commandId: CommandId.make(`create-${workspaceId}`),
        workspaceId,
        name: `Bench ${workspaceId}`,
      }),
    /** Starts a job and resolves once this client saw it succeed, with each milestone's time. */
    runJob: Effect.fn("serverMetrics.runJob")(function* (workspaceId: WorkspaceId, name: string) {
      const jobId = JobId.make(name);
      const seen = yield* track(jobId);
      const dispatchedAt = yield* nowMs;
      yield* dispatch({
        type: "job.start",
        commandId: CommandId.make(`start-${name}`),
        jobId,
        workspaceId,
        input: `bench ${name}`,
      });
      const answeredAt = yield* nowMs;
      const doneAt = yield* Deferred.await(seen.done).pipe(
        Effect.timeoutOrElse({
          duration: JOB_TIMEOUT,
          orElse: () => new MetricsError({ message: `job ${name} never succeeded` }),
        }),
      );
      const startedAt = yield* Deferred.await(seen.started);
      const progressAt = yield* Deferred.await(seen.progress).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(1),
          orElse: () => new MetricsError({ message: `job ${name} sent no progress` }),
        }),
      );
      jobs.delete(jobId);
      return {
        dispatchedAt,
        doneAt,
        dispatchMs: answeredAt - dispatchedAt,
        toStartedMs: startedAt - dispatchedAt,
        toProgressMs: progressAt - dispatchedAt,
        toDoneMs: doneAt - dispatchedAt,
        doneLagMs: doneAt - (seen.lastProgressAt ?? doneAt),
      };
    }),
    /** Starts a job and cancels it at once, so cancelled work must be freed too. */
    cancelJob: Effect.fn("serverMetrics.cancelJob")(function* (
      workspaceId: WorkspaceId,
      name: string,
    ) {
      const jobId = JobId.make(name);
      yield* dispatch({
        type: "job.start",
        commandId: CommandId.make(`start-${name}`),
        jobId,
        workspaceId,
        input: `bench ${name}`,
      });
      yield* dispatch({ type: "job.cancel", commandId: CommandId.make(`cancel-${name}`), jobId });
    }),
    /** Fails if any of this client's subscriptions was lost since it attached. */
    healthy: Effect.flatMap(Ref.get(lost), (message) =>
      message === undefined ? Effect.void : Effect.fail(new MetricsError({ message })),
    ),
  };
});

type Client = Effect.Success<ReturnType<typeof attachClient>>;

const workspaceIdAt = (index: number) => WorkspaceId.make(`bench-workspace-${index}`);

/** Creates workspaces `from` to `from + count`, each holding a few finished jobs. */
const seedWorkspaces = Effect.fn("serverMetrics.seedWorkspaces")(function* (
  server: Server,
  from: number,
  count: number,
) {
  const ids = Array.from({ length: count }, (_, index) => workspaceIdAt(from + index));
  const client = yield* attachClient(server, ids);
  yield* Effect.forEach(ids, client.createWorkspace, { discard: true });
  yield* Effect.forEach(
    ids,
    (workspaceId) =>
      Effect.forEach(
        Array.from({ length: SEED_JOBS }, (_, job) => `${workspaceId}-seed-${job}`),
        (name) => client.runJob(workspaceId, name),
        { discard: true },
      ),
    { concurrency: "unbounded", discard: true },
  );
  yield* client.healthy;
  return ids;
}, Effect.scoped);

/** Jobs back to back on one fresh workspace, as one client sees them. */
const sequentialJobs = Effect.fn("serverMetrics.sequentialJobs")(function* (
  server: Server,
  workspace: number,
  jobs: number,
) {
  const workspaceId = workspaceIdAt(workspace);
  const client = yield* attachClient(server, [workspaceId]);
  yield* client.createWorkspace(workspaceId);
  yield* server.loopStart;
  const first = yield* nowMs;
  const results = yield* Effect.forEach(
    Array.from({ length: jobs }, (_, index) => `${workspaceId}-job-${index}`),
    (name) => client.runJob(workspaceId, name),
  );
  const elapsed = (yield* nowMs) - first;
  const loop = yield* server.loopRead;
  yield* client.healthy;
  return { results, elapsed, loop };
}, Effect.scoped);

/**
 * Attaches one client per entry, lets them settle, then drops all of them at once and reconnects
 * them: the time until every subscription delivered its snapshot again, and the loop delay across it.
 */
const reconnectAll = Effect.fn("serverMetrics.reconnectAll")(function* (
  server: Server,
  clientWorkspaces: ReadonlyArray<ReadonlyArray<WorkspaceId>>,
  settleSeconds: number,
) {
  // Each client gets its own scope so they can be dropped on cue; the server's scope still closes
  // any left open when a step fails or is interrupted.
  const clientScope = Effect.acquireRelease(Scope.make(), (scope, exit) =>
    Scope.close(scope, exit),
  );
  const attachAll = (scopes: ReadonlyArray<Scope.Closeable>) =>
    Effect.forEach(
      scopes,
      (scope, index) =>
        attachClient(server, clientWorkspaces[index] ?? []).pipe(Scope.provide(scope)),
      { concurrency: "unbounded" },
    );
  const clients = yield* Effect.forEach(clientWorkspaces, () => clientScope);
  const first = yield* attachAll(clients);
  yield* Effect.sleep(Duration.seconds(settleSeconds));
  yield* Effect.forEach(first, (client) => client.healthy, { discard: true });
  yield* server.loopStart;
  const dropped = yield* nowMs;
  yield* Effect.forEach(clients, (scope) => Scope.close(scope, Exit.void), {
    concurrency: "unbounded",
    discard: true,
  });
  const reopened = yield* Effect.forEach(clientWorkspaces, () => clientScope);
  const second = yield* attachAll(reopened);
  const resubscribedMs = Math.round((yield* nowMs) - dropped);
  const loop = yield* server.loopRead;
  yield* Effect.forEach(second, (client) => client.healthy, { discard: true });
  yield* Effect.forEach(reopened, (scope) => Scope.close(scope, Exit.void), { discard: true });
  return { resubscribedMs, loopDelayP99Ms: round(loop.p99), loopDelayMaxMs: round(loop.max) };
});

/**
 * Every workspace runs jobs back to back while one client watches all of them: a warmup, then a
 * measured window. Jobs queue behind the worker's concurrency, so `jobMs` grows with the count.
 */
const workingWindow = Effect.fn("serverMetrics.workingWindow")(function* (
  server: Server,
  workspaceIds: ReadonlyArray<WorkspaceId>,
  timing: { readonly warmupSeconds: number; readonly windowSeconds: number },
  tag: string,
  profile:
    | Effect.Effect<void, MetricsError | PlatformError.PlatformError | Schema.SchemaError>
    | undefined,
) {
  const client = yield* attachClient(server, workspaceIds);
  const jobs = { running: true };
  const results: Array<Effect.Success<ReturnType<Client["runJob"]>>> = [];
  const loops = yield* Effect.forEach(workspaceIds, (workspaceId) =>
    Effect.gen(function* () {
      for (let job = 0; jobs.running; job++) {
        results.push(yield* client.runJob(workspaceId, `${workspaceId}-${tag}-${job}`));
      }
    }).pipe(Effect.forkScoped),
  );
  yield* Effect.sleep(Duration.seconds(timing.warmupSeconds));
  const windowStart = yield* nowMs;
  const window = yield* server.measure(timing.windowSeconds);
  const windowEnd = yield* nowMs;
  if (profile !== undefined) yield* profile;
  jobs.running = false;
  yield* Fiber.joinAll(loops).pipe(
    Effect.timeoutOrElse({
      duration: JOB_TIMEOUT,
      orElse: () => new MetricsError({ message: "the working jobs never drained" }),
    }),
  );
  yield* client.healthy;
  const point: WorkingPoint = { ...window, ...workingJobs(results, windowStart, windowEnd) };
  return point;
}, Effect.scoped);

const SCENARIOS = [
  "startup",
  "rest",
  "firstJob",
  "quiet",
  "clients",
  "pipeline",
  "working",
] as const;

interface RunOptions {
  readonly checkout: string;
  readonly workspaces: ReadonlyArray<number>;
  readonly only: ReadonlyArray<string>;
  readonly soakMinutes: number;
  readonly runs: number;
  /** Also runs the upper-bound stress cases, such as the 20-client reconnect storm. */
  readonly stress: boolean;
  readonly profile: Profile;
  /** Where full CPU and allocation profiles go; none are written without it. */
  readonly profileDir: string | undefined;
}

/** One pass: startup, rest and firstJob share a server; every other scenario gets its own. */
const runOnce = Effect.fn("serverMetrics.runOnce")(function* (options: RunOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const machine = yield* watchMachine;
  // The OS temp dir, so no measured server ever opens a checkout's or the user's home.
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-server-metrics-" });
  const environment: Environment = { home, serverDir: path.join(options.checkout, "apps/server") };
  const wanted = (scenario: string) => options.only.length === 0 || options.only.includes(scenario);
  const measured: { -readonly [K in keyof Measured]: Measured[K] } = {};
  const profiles: Record<string, ProfileSummary> = {};
  let soakHeapGrowth: ReturnType<typeof heapGrowth> | undefined;
  let soakRetainerGrowth: ReturnType<typeof retainerGrowth> | undefined;
  const withServer = <A, E, R>(name: string, body: (server: Server) => Effect.Effect<A, E, R>) =>
    Effect.scoped(Effect.flatMap(startServer(environment, name), body)).pipe(
      Effect.tap(() => Console.error(`${name}: done`)),
      // Names the scenario and its cause in one line, instead of a stack from deep in the RPC client.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.fail(
            new MetricsError({
              message: `the ${name} scenario failed: ${describeFailure(Cause.squash(cause))}`,
            }),
          ),
      ),
    );
  const profile = Effect.fn("serverMetrics.saveProfile")(function* (server: Server, name: string) {
    const { summary, raw } = yield* server.profile(options.profile.profileSeconds);
    profiles[name] = summary;
    if (options.profileDir === undefined) return;
    yield* fs.makeDirectory(options.profileDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(options.profileDir, `${name}.cpuprofile`),
      encodeJson(raw.cpu),
    );
    yield* fs.writeFileString(
      path.join(options.profileDir, `${name}.heapprofile`),
      encodeJson(raw.heap),
    );
  });

  if (wanted("startup") || wanted("rest") || wanted("firstJob")) {
    yield* withServer("rest", (server) =>
      Effect.gen(function* () {
        measured.startup = { readyMs: server.readyMs };
        if (wanted("rest")) {
          yield* Effect.sleep(Duration.seconds(options.profile.settleSeconds));
          measured.rest = yield* server.measure(options.profile.windowSeconds);
        }
        if (wanted("firstJob")) {
          const { results } = yield* sequentialJobs(server, 0, options.runs);
          measured.firstJob = {
            dispatchMs: spread(results.map((result) => result.dispatchMs)),
            toStartedMs: spread(results.map((result) => result.toStartedMs)),
            toProgressMs: spread(results.map((result) => result.toProgressMs)),
            toDoneMs: spread(results.map((result) => result.toDoneMs)),
          };
        }
      }),
    );
  }
  if (wanted("quiet")) {
    yield* withServer("quiet", (server) =>
      Effect.gen(function* () {
        const points: Array<{ workspaces: number; window: Window }> = [];
        let open = 0;
        for (const workspaces of options.workspaces) {
          if (workspaces > open) yield* seedWorkspaces(server, open, workspaces - open);
          open = Math.max(open, workspaces);
          yield* Effect.sleep(Duration.seconds(options.profile.settleSeconds));
          points.push({ workspaces, window: yield* server.measure(options.profile.windowSeconds) });
        }
        const last = points.at(-1);
        if (last) measured.quiet = last.window;
        // The first workspace also loads modules once, so the fit leaves out 0 workspaces.
        const withWorkspaces = points.filter(({ workspaces }) => workspaces > 0);
        const fitted = withWorkspaces.length >= 2 ? withWorkspaces : points;
        const fit = (pick: (window: Window) => number) =>
          round(slope(fitted.map(({ workspaces, window }) => [workspaces, pick(window)])), 3);
        measured.scaling = {
          heapMBPerWorkspace: fit((window) => window.heapAfterGcMB),
          rssMBPerWorkspace: fit((window) => window.rssMB),
          cpuPctPerWorkspace: fit((window) => window.cpuPct),
          wakeupsPerWorkspace: points.every(({ window }) => window.wakeupsPerSec !== null)
            ? fit((window) => window.wakeupsPerSec ?? 0)
            : null,
          points: points.map(({ workspaces, window }) => [
            workspaces,
            window.cpuPct,
            window.wakeupsPerSec,
            window.rssMB,
            window.heapAfterGcMB,
          ]),
        };
        yield* profile(server, "quiet");
      }),
    );
  }
  if (wanted("clients")) {
    yield* withServer("clients", (server) =>
      Effect.gen(function* () {
        const most = Math.max(
          RECONNECT_WORKSPACES,
          options.stress ? STORM_CLIENTS : 0,
          ...options.workspaces,
        );
        const workspaces = yield* seedWorkspaces(server, 0, most);
        const attached: Record<string, Window> = {};
        for (const count of options.workspaces) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* attachClient(server, workspaces.slice(0, count));
              yield* Effect.sleep(Duration.seconds(options.profile.settleSeconds));
              attached[`${count}`] = yield* server.measure(options.profile.windowSeconds);
              yield* client.healthy;
            }),
          );
        }
        const reconnect = yield* reconnectAll(
          server,
          Array.from({ length: RECONNECT_CLIENTS }, () =>
            workspaces.slice(0, RECONNECT_WORKSPACES),
          ),
          options.profile.settleSeconds,
        );
        const storm = options.stress
          ? yield* reconnectAll(
              server,
              workspaces.slice(0, STORM_CLIENTS).map((workspace) => [workspace]),
              options.profile.settleSeconds,
            )
          : undefined;
        measured.clients = {
          attached,
          reconnect: {
            clients: RECONNECT_CLIENTS,
            workspacesPerClient: RECONNECT_WORKSPACES,
            ...reconnect,
          },
          ...(storm ? { storm: { clients: STORM_CLIENTS, workspacesPerClient: 1, ...storm } } : {}),
        };
      }),
    );
  }
  if (wanted("pipeline")) {
    yield* withServer("pipeline", (server) =>
      Effect.gen(function* () {
        const { results, elapsed, loop } = yield* sequentialJobs(
          server,
          0,
          options.profile.pipelineJobs,
        );
        measured.pipeline = {
          toStartedMs: spread(results.map((result) => result.toStartedMs)),
          doneLagMs: spread(results.map((result) => result.doneLagMs)),
          msPerJob: Math.round(elapsed / results.length),
          loopDelayP99Ms: round(loop.p99),
          loopDelayMaxMs: round(loop.max),
          gcPauseMs: round(loop.gcMs),
        };
      }),
    );
  }
  if (wanted("working")) {
    yield* withServer("working", (server) =>
      Effect.gen(function* () {
        const counts = options.profile.workingWorkspaces;
        const workspaces = yield* seedWorkspaces(server, 0, Math.max(...counts));
        const active: Record<string, WorkingPoint> = {};
        for (const [index, count] of counts.entries()) {
          active[`${count}`] = yield* workingWindow(
            server,
            workspaces.slice(0, count),
            {
              warmupSeconds: options.profile.workingWarmupSeconds,
              windowSeconds: options.profile.workingSeconds,
            },
            `w${index}`,
            index === counts.length - 1 ? profile(server, "working") : undefined,
          );
        }
        const fit = (pick: (point: WorkingPoint) => number) =>
          round(slope(counts.map((count) => [count, pick(active[`${count}`]!)] as const)), 3);
        measured.working = {
          active,
          heapMBPerWorkspace: fit((point) => point.heapAfterGcMB),
          rssMBPerWorkspace: fit((point) => point.rssMB),
          cpuPctPerWorkspace: fit((point) => point.cpuPct),
          loopDelayP99MsPerWorkspace: fit((point) => point.loopDelayP99Ms),
        };
      }),
    );
  }
  if (options.soakMinutes > 0) {
    yield* withServer("soak", (server) =>
      Effect.gen(function* () {
        const soakMs = options.soakMinutes * 60_000;
        let workspaces = yield* seedWorkspaces(server, 0, SOAK_WORKSPACES);
        let created = SOAK_WORKSPACES;
        const clientScope = Effect.acquireRelease(Scope.make(), (scope, exit) =>
          Scope.close(scope, exit),
        );
        let scope = yield* clientScope;
        let client = yield* attachClient(server, workspaces).pipe(Scope.provide(scope));
        yield* Effect.sleep(Duration.seconds(options.profile.settleSeconds));
        // The first snapshot inflates RSS once, so the slopes start after it.
        const snapshots = [yield* server.snapshot];
        const samples: Array<{
          hours: number;
          heapMB: number;
          rssMB: number;
          processes: number | null;
        }> = [];
        const start = yield* nowMs;
        const elapsed = Effect.map(nowMs, (now) => now - start);
        let snapshotRssMB = 0;
        const takeSample = Effect.gen(function* () {
          const hours = (yield* elapsed) / 3_600_000;
          const window = yield* server.measure(5);
          // Windows lists no descendants, which is not the same as having none.
          const processes =
            platform === "win32"
              ? null
              : yield* descendantsOf(server.pid).pipe(
                  Effect.map((found) => found.length),
                  Effect.orElseSucceed(() => null),
                );
          samples.push({
            hours,
            heapMB: window.heapAfterGcMB,
            rssMB: window.rssMB - snapshotRssMB,
            processes,
          });
          yield* Console.error(
            `soak ${round(hours * 60)} min: heap ${window.heapAfterGcMB} MB, RSS ${window.rssMB} MB${processes === null ? "" : `, ${processes} child processes`}`,
          );
        });
        // Ten samples over the soak, at most two minutes apart.
        const sampleEvery = Math.min(120_000, Math.max(10_000, soakMs / 10));
        let nextSample = 0;
        for (let job = 0; (yield* elapsed) < soakMs; job++) {
          if (snapshots.length === 1 && (yield* elapsed) >= soakMs / 2) {
            // RSS the snapshot itself added stays off the slope: later samples drop the step.
            const before = (yield* sampleProcess(server.pid)).rss;
            snapshots.push(yield* server.snapshot);
            snapshotRssMB = Math.max(0, ((yield* sampleProcess(server.pid)).rss - before) / 1e6);
          }
          if ((yield* elapsed) >= nextSample) {
            yield* takeSample;
            nextSample += sampleEvery;
          }
          // Users come and go: a new workspace replaces the oldest, a job is cancelled, and the
          // client reconnects, so state kept per workspace, job or connection must be freed.
          if (job > 0 && job % SOAK_CHURN_JOBS === 0) {
            yield* client.healthy;
            const [fresh] = yield* seedWorkspaces(server, created, 1);
            created++;
            if (fresh === undefined)
              return yield* new MetricsError({ message: "no soak workspace to churn" });
            workspaces = [...workspaces.slice(1), fresh];
            yield* client.cancelJob(fresh, `${fresh}-cancel-${job}`);
            yield* Scope.close(scope, Exit.void);
            scope = yield* clientScope;
            client = yield* attachClient(server, workspaces).pipe(Scope.provide(scope));
          }
          // Round robin, so two soaks run the same jobs in the same workspaces.
          const workspaceId = workspaces[job % workspaces.length]!;
          yield* client.runJob(workspaceId, `${workspaceId}-soak-${job}`);
          yield* Effect.sleep(
            Duration.millis(Math.max(0, (job + 1) * SOAK_JOB_SECONDS * 1_000 - (yield* elapsed))),
          );
        }
        yield* takeSample;
        yield* client.healthy;
        const perHour = (pick: (sample: (typeof samples)[number]) => number) =>
          round(slope(samples.map((sample) => [sample.hours, pick(sample)])));
        measured.soak = {
          minutes: options.soakMinutes,
          heapMBPerHour: perHour(({ heapMB }) => heapMB),
          rssMBPerHour: perHour(({ rssMB }) => rssMB),
          ...(samples.some(({ processes }) => processes === null)
            ? {}
            : { childProcessesPerHour: perHour(({ processes }) => processes ?? 0) }),
        };
        snapshots.push(yield* server.snapshot);
        soakHeapGrowth = heapGrowth(snapshots[0]!.byConstructor, snapshots.at(-1)!.byConstructor);
        soakRetainerGrowth = retainerGrowth(snapshots.map((snapshot) => snapshot.retainers));
      }),
    );
  }
  measured.machine = yield* machine;
  return { measured: measured as Measured, profiles, soakHeapGrowth, soakRetainerGrowth };
}, Effect.scoped);

/** Settings the measured server takes as flags, so a `.env` cannot change them. */
const FLAG_SETTINGS = new Set(["TOOLSPELL_HOME", "TOOLSPELL_HOST", "TOOLSPELL_PORT"]);

/**
 * The settings a checkout's `.env` hands its server, which reads it whatever the environment
 * says: their names and a hash of their values, or "" for none.
 */
const dotEnvSettings = Effect.fn("serverMetrics.dotEnvSettings")(function* (checkout: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(checkout, ".env");
  const provider = ConfigProvider.fromDotEnvContents(
    yield* fs
      .readFileString(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(""))),
  );
  const set: Array<readonly [string, string]> = [];
  for (const name of SETTING_NAMES) {
    if (FLAG_SETTINGS.has(name)) continue;
    const value = yield* Config.option(Config.String(name))
      .parse(provider)
      .pipe(
        Effect.mapError(
          (cause) => new MetricsError({ message: `${file}: ${describeFailure(cause)}` }),
        ),
      );
    if (Option.isSome(value)) set.push([name, value.value]);
  }
  if (set.length === 0) return "";
  const values = set.map(([name, value]) => `${name}=${value}`).join("\n");
  return `${set.map(([name]) => name).join(",")} #${(Hash.string(values) >>> 0).toString(36)}`;
});

const metaFor = Effect.fn("serverMetrics.metaFor")(function* (options: RunOptions) {
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const node = yield* HostProcess.ExecutablePath;
  const cpus =
    platform === "win32"
      ? Option.fromNullishOr(environment.NUMBER_OF_PROCESSORS)
      : yield* output("getconf", ["_NPROCESSORS_ONLN"]);
  return {
    platform: `${platform}-${process.arch}`,
    cpus: Option.getOrNull(Option.map(cpus, Number)),
    node: Option.getOrNull(yield* output(node, ["--version"])),
    commit: Option.getOrNull(
      yield* output("git", ["rev-parse", "--short=12", "HEAD"], options.checkout),
    ),
    profile: options.profile === PROFILES.quick ? "quick" : "full",
    dotEnv: yield* dotEnvSettings(options.checkout),
    workspaces: options.workspaces.join(","),
    runs: options.runs,
    soakMinutes: options.soakMinutes,
    stress: options.stress,
    loadBefore: yield* machineLoad,
    measuredAt: DateTime.formatIso(yield* DateTime.now),
  };
});

const writeMetrics = Effect.fn("serverMetrics.writeMetrics")(function* (
  out: Option.Option<string>,
  metrics: ServerMetrics,
) {
  const fs = yield* FileSystem.FileSystem;
  const json = yield* encodeMetrics(metrics);
  if (Option.isNone(out)) return yield* Console.log(json);
  // A sibling then a rename, so a failed write keeps the previous file whole.
  const temp = `${out.value}.tmp`;
  yield* fs.writeFileString(temp, `${json}\n`);
  yield* fs.rename(temp, out.value);
});

const readMetrics = Effect.fn("serverMetrics.readMetrics")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* decodeJson(ServerMetrics)(yield* fs.readFileString(file));
});

const readFloors = Effect.fn("serverMetrics.readFloors")(function* (file: Option.Option<string>) {
  if (Option.isNone(file)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  return yield* decodeJson(Floors)(yield* fs.readFileString(file.value));
});

/** Prints the comparison and sets exit code 1 when a metric got worse. */
const report = Effect.fn("serverMetrics.report")(function* (
  before: ServerMetrics,
  after: ServerMetrics,
  threshold: number,
  floors: Floors | undefined,
) {
  const mismatch = runMismatch(before, after);
  if (mismatch !== undefined) return yield* new MetricsError({ message: mismatch });
  const { table, regressed, improved, noisy, compared, warnings } = compareMetrics(
    before,
    after,
    threshold,
    floors,
  );
  yield* Console.log(table);
  for (const warning of warnings) yield* Console.error(`Warning: ${warning}`);
  if (compared === 0) {
    return yield* new MetricsError({
      message: "the two files share no metric, so nothing was compared",
    });
  }
  if (noisy.length) yield* Console.error(`Moved, but too noisy to gate on: ${noisy.join(", ")}`);
  if (improved.length) yield* Console.error(`Better: ${improved.join(", ")}`);
  if (regressed.length === 0) return;
  yield* Console.error(`Worse: ${regressed.join(", ")}`);
  yield* Effect.sync(() => {
    process.exitCode = 1;
  });
});

const thresholdFlag = Flag.Int("threshold").pipe(
  Flag.withDescription("Percent a metric must move, past its noise floor, to count."),
  Flag.withDefault(10),
);
const floorsFlag = Flag.String("floors").pipe(
  Flag.withDescription("Floors file from `noise --out`, calibrated on this machine."),
  Flag.optional,
);
const runFlags = {
  runs: Flag.Int("runs").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("firstJob jobs to time. Default 5, 3 with --quick."),
    Flag.optional,
  ),
  workspaces: Flag.String("workspaces").pipe(
    Flag.withDescription(
      "Workspace counts the quiet and clients scenarios measure. Default 0,5,10,20; 0,10 with --quick.",
    ),
    Flag.optional,
  ),
  quick: Flag.Boolean("quick").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Shorter windows, fewer jobs and fewer points, for a per-PR or nightly check. Compare quick runs only with quick runs.",
    ),
  ),
  only: Flag.String("only").pipe(
    Flag.withDescription(`Scenarios to run, comma separated: ${SCENARIOS.join(", ")}.`),
    Flag.optional,
  ),
  stress: Flag.Boolean("stress").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      `Also run upper bounds no user hits daily: clients drops ${STORM_CLIENTS} clients at once and reconnects them.`,
    ),
  ),
  soak: Flag.Int("soak").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    Flag.withDescription(
      `Minutes of soak: ${SOAK_WORKSPACES} workspaces under one client, a job every ${SOAK_JOB_SECONDS} s round robin. Every ${SOAK_CHURN_JOBS} jobs a new workspace replaces the oldest, a job is cancelled and the client reconnects. Reports heap, RSS and child-process slopes per hour, the constructors that grew, and the objects whose retained size grew at each of three snapshots with the path that holds them. Runs alone unless --only names more.`,
    ),
    Flag.withDefault(0),
  ),
};
interface RunFlags {
  readonly runs: Option.Option<number>;
  readonly workspaces: Option.Option<string>;
  readonly quick: boolean;
  readonly only: Option.Option<string>;
  readonly stress: boolean;
  readonly soak: number;
}

const toRunOptions = Effect.fn("serverMetrics.toRunOptions")(function* (
  flags: RunFlags,
  checkout: string,
  profileDir: string | undefined,
) {
  const path = yield* Path.Path;
  const profile = flags.quick ? PROFILES.quick : PROFILES.full;
  const selection = parseRunSelection({
    only: Option.getOrElse(flags.only, () => ""),
    workspaces: Option.getOrElse(flags.workspaces, () => profile.workspaces),
    soak: flags.soak,
    scenarios: SCENARIOS,
  });
  if ("error" in selection) return yield* new MetricsError({ message: selection.error });
  const options: RunOptions = {
    checkout: path.resolve(checkout),
    workspaces: selection.workspaces,
    only: selection.only,
    soakMinutes: flags.soak,
    runs: Option.getOrElse(flags.runs, () => profile.firstJobRuns),
    stress: flags.stress,
    profile,
    profileDir,
  };
  return options;
});

const runCommand = Command.make(
  "run",
  {
    ...runFlags,
    out: Flag.String("out").pipe(Flag.withDescription("JSON file to write."), Flag.optional),
    checkout: Flag.String("checkout").pipe(
      Flag.withDescription("Checkout whose server to measure, with dependencies installed."),
      Flag.optional,
    ),
    repeat: Flag.Int("repeat").pipe(
      Flag.withSchema(PositiveInt),
      Flag.withDescription("Runs to record in one file."),
      Flag.withDefault(1),
    ),
  },
  Effect.fn("serverMetrics.run")(function* (input) {
    const path = yield* Path.Path;
    const checkout = Option.getOrElse(input.checkout, () =>
      path.resolve(import.meta.dirname, "../../.."),
    );
    const profileDir = Option.getOrUndefined(
      Option.map(input.out, (out) => `${out.replace(/\.json$/, "")}-profiles`),
    );
    const options = yield* toRunOptions(input, checkout, profileDir);
    const meta = yield* metaFor(options);
    const runs: Measured[] = [];
    let last: Effect.Success<ReturnType<typeof runOnce>> | undefined;
    for (let index = 0; index < input.repeat; index++) {
      last = yield* runOnce(options);
      runs.push(last.measured);
    }
    yield* writeMetrics(input.out, {
      meta: { ...meta, loadAfter: yield* machineLoad },
      runs,
      ...(last ? { profiles: last.profiles } : {}),
      ...(last?.soakHeapGrowth ? { soakHeapGrowth: last.soakHeapGrowth } : {}),
      ...(last?.soakRetainerGrowth ? { soakRetainerGrowth: last.soakRetainerGrowth } : {}),
    });
  }),
).pipe(
  Command.withDescription(
    "Measure a checkout's server: startup, rest and first job on one server, then quiet workspaces (with their cost per workspace), clients, the job pipeline, many workspaces working and an optional soak on servers of their own.",
  ),
);

const abCommand = Command.make(
  "ab",
  {
    ...runFlags,
    checkoutA: Argument.String("checkout-a").pipe(Argument.withDescription("Baseline checkout.")),
    checkoutB: Argument.String("checkout-b").pipe(Argument.withDescription("Candidate checkout.")),
    rounds: Flag.Int("rounds").pipe(
      Flag.withSchema(PositiveInt),
      Flag.withDescription("Rounds; each runs A and B once, alternating which goes first."),
      Flag.withDefault(3),
    ),
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Directory for a.json and b.json."),
      Flag.withDefault("server-metrics-ab"),
    ),
    threshold: thresholdFlag,
    floors: floorsFlag,
  },
  Effect.fn("serverMetrics.ab")(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const outDir = path.resolve(input.outDir);
    const floors = yield* readFloors(input.floors);
    yield* fs.makeDirectory(outDir, { recursive: true });
    const sides = [
      yield* toRunOptions(input, input.checkoutA, undefined),
      yield* toRunOptions(input, input.checkoutB, undefined),
    ] as const;
    const metas = [yield* metaFor(sides[0]), yield* metaFor(sides[1])] as const;
    const mismatch = runMismatch({ meta: metas[0], runs: [] }, { meta: metas[1], runs: [] });
    if (mismatch !== undefined) return yield* new MetricsError({ message: mismatch });
    // Written up front and after every run; compare takes unequal run counts.
    const saved = yield* runAbRounds({
      rounds: input.rounds,
      outDir,
      runSide: (side) => runOnce(sides[side]).pipe(Effect.map((run) => run.measured)),
      save: Effect.fn("serverMetrics.abSaveFile")(function* (side, runs) {
        const file: ServerMetrics = {
          meta: { ...metas[side], loadAfter: yield* machineLoad },
          runs: [...runs],
        };
        yield* writeMetrics(Option.some(path.join(outDir, side === 0 ? "a.json" : "b.json")), file);
        return file;
      }),
    });
    yield* report(saved[0], saved[1], input.threshold, floors);
  }),
).pipe(
  Command.withDescription(
    "Run two checkouts alternately on this machine and compare them. Each needs its dependencies installed; the harness comes from this script.",
  ),
);

const compareCommand = Command.make(
  "compare",
  {
    before: Argument.String("before").pipe(Argument.withDescription("Baseline JSON.")),
    after: Argument.String("after").pipe(Argument.withDescription("Candidate JSON.")),
    threshold: thresholdFlag,
    floors: floorsFlag,
  },
  Effect.fn("serverMetrics.compare")(function* (input) {
    yield* report(
      yield* readMetrics(input.before),
      yield* readMetrics(input.after),
      input.threshold,
      yield* readFloors(input.floors),
    );
  }),
).pipe(
  Command.withDescription(
    "Markdown table of two result files, lower is better. With 2+ runs a side, a metric counts only when the 95% bootstrap interval of the median difference clears the threshold and its noise floor. Metrics too noisy to gate on are shown but never counted. Refuses files whose profile or checkout .env settings differ, and leaves out, with a note, scenarios whose workload (--workspaces, --runs, --soak, --stress) differs. Warns when either side ran under heavy machine load. Exits 1 on a regression.",
  ),
);

const noiseCommand = Command.make(
  "noise",
  {
    dirs: Argument.String("dir").pipe(
      Argument.withDescription("An `ab` out dir (a.json and b.json) of one commit against itself."),
      Argument.atLeast(1),
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription("Floors file to write, for `compare --floors` and `ab --floors`."),
      Flag.optional,
    ),
  },
  Effect.fn("serverMetrics.noise")(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pairs = yield* Effect.forEach(input.dirs, (dir) =>
      Effect.gen(function* () {
        const a = yield* readMetrics(path.join(dir, "a.json"));
        const b = yield* readMetrics(path.join(dir, "b.json"));
        const problem = noisePairProblem(dir, a, b);
        if (problem !== undefined) return yield* new MetricsError({ message: problem });
        for (const [file, metrics] of [
          ["a.json", a],
          ["b.json", b],
        ] as const) {
          for (const warning of loadWarnings(path.join(dir, file), metrics)) {
            yield* Console.error(`Warning: ${warning}`);
          }
        }
        return [dir, a, b] as const;
      }),
    );
    const platformProblem = noisePlatformProblem(
      pairs.flatMap(([dir, a, b]) => [
        [path.join(dir, "a.json"), a] as const,
        [path.join(dir, "b.json"), b] as const,
      ]),
    );
    if (platformProblem !== undefined) return yield* new MetricsError({ message: platformProblem });
    const { rows, floors, table } = noiseReport(pairs.map(([, a, b]) => [a, b] as const));
    if (rows.length === 0) {
      return yield* new MetricsError({
        message: "no metric was measured on both sides of any pair, so nothing was calibrated",
      });
    }
    yield* Console.log(table);
    if (Option.isSome(input.out)) {
      yield* fs.writeFileString(input.out.value, `${yield* encodeFloors(floors)}\n`);
    }
  }),
).pipe(
  Command.withDescription(
    "Spread of every metric over A/A runs (`ab <same> <same>`), a calibrated floor covering the half ranges and median differences these runs showed, and which metrics are too noisy to gate on. ⚠ marks a calibrated floor above the default. Refuses directories whose two files record different commits, and files from different platforms.",
  ),
);

const serverMetricsCommand = Command.make("server-metrics").pipe(
  Command.withDescription(
    `Measure the Toolspell server process with its fake runner, on Linux, macOS and Windows. Every server runs on a temp home and is stopped by the PID it was started with.

Which scenario answers what:
  working     Many workspaces running jobs at once, one client watching all: steer performance work by its loop delay, done lag and jobs per minute.
  pipeline    One workspace's overhead per job: dispatch to started, last progress to done.
  clients     What an attached client costs, and a user's ${RECONNECT_CLIENTS} devices reconnecting. --stress adds the ${STORM_CLIENTS}-client storm, an upper bound.
  quiet       Idle cost per workspace (the scaling fit); rest is an idle server.
  firstJob    A new job's latency as a client sees it; startup is the time to a served /health.
  --soak <m>  Heap and RSS slopes under churn, to spot leaks.

Trust a change only from \`ab\` on one machine. compare gates on floors (calibrate them with \`noise\` from A/A runs), shows metrics too noisy to gate on without counting them, and warns when other processes loaded the machine; rerun then. --quick suits a per-PR or nightly check; decide on full runs.`,
  ),
  Command.withSubcommands([runCommand, abCommand, compareCommand, noiseCommand]),
);

if (import.meta.main) {
  Command.run(serverMetricsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        FetchHttpClient.layer,
        Net.layer,
        Socket.layerWebSocketConstructorGlobal,
      ),
    ),
    Effect.catchTags({
      MetricsError: (error) =>
        Console.error(`server-metrics: ${error.message}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
    }),
    NodeRuntime.runMain,
  );
}
