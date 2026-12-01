// @effect-diagnostics nodeBuiltinImport:off - the OS account's home and the checkout are read before any Effect runtime.
import { settings, settingsOnly } from "@toolspell/shared/config";
import type { OtlpProtocol } from "@toolspell/shared/observability";
import { homeStateDir, type HomeHost } from "@toolspell/shared/runtimeState";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface ObservabilitySettings {
  /** The lowest level the server prints. */
  readonly logLevel: LogLevel.LogLevel;
  /** The lowest span level the trace file and an OTLP collector get. */
  readonly traceMinLevel: LogLevel.LogLevel;
  readonly traceMaxBytes: number;
  /** Rotated trace files kept beside the current one. */
  readonly traceMaxFiles: number;
  readonly traceBatchWindow: Duration.Duration;
  /** Full OTLP/HTTP endpoints; a signal without one is not exported. */
  readonly otlpTracesUrl: Option.Option<string>;
  readonly otlpMetricsUrl: Option.Option<string>;
  readonly otlpLogsUrl: Option.Option<string>;
  readonly otlpProtocol: OtlpProtocol;
  /** Unparsed `key=value` pairs; collectors take API keys in them. */
  readonly otlpHeaders: Option.Option<Redacted.Redacted<string>>;
  readonly otlpExportInterval: Duration.Duration;
}

export const DEFAULT_OBSERVABILITY: ObservabilitySettings = {
  logLevel: "Info",
  traceMinLevel: "Info",
  traceMaxBytes: 10 * 1024 * 1024,
  traceMaxFiles: 10,
  traceBatchWindow: Duration.seconds(1),
  otlpTracesUrl: Option.none(),
  otlpMetricsUrl: Option.none(),
  otlpLogsUrl: Option.none(),
  otlpProtocol: "http/json",
  otlpHeaders: Option.none(),
  otlpExportInterval: Duration.seconds(10),
};

const urlSetting = (config: Config.Config<URL>) =>
  config.pipe(Config.option, Config.map(Option.map((url) => url.href)));

/** The observability settings, each defaulted. */
export const observabilityConfig: Config.Config<ObservabilitySettings> = Config.all({
  logLevel: settings.TOOLSPELL_LOG_LEVEL.pipe(Config.withDefault(DEFAULT_OBSERVABILITY.logLevel)),
  traceMinLevel: settings.TOOLSPELL_TRACE_MIN_LEVEL.pipe(
    Config.withDefault(DEFAULT_OBSERVABILITY.traceMinLevel),
  ),
  traceMaxBytes: settings.TOOLSPELL_TRACE_MAX_BYTES.pipe(
    Config.withDefault(DEFAULT_OBSERVABILITY.traceMaxBytes),
  ),
  traceMaxFiles: settings.TOOLSPELL_TRACE_MAX_FILES.pipe(
    Config.withDefault(DEFAULT_OBSERVABILITY.traceMaxFiles),
  ),
  traceBatchWindow: settings.TOOLSPELL_TRACE_BATCH_WINDOW_MS.pipe(
    Config.map(Duration.millis),
    Config.withDefault(DEFAULT_OBSERVABILITY.traceBatchWindow),
  ),
  otlpTracesUrl: urlSetting(settings.TOOLSPELL_OTLP_TRACES_URL),
  otlpMetricsUrl: urlSetting(settings.TOOLSPELL_OTLP_METRICS_URL),
  otlpLogsUrl: urlSetting(settings.TOOLSPELL_OTLP_LOGS_URL),
  otlpProtocol: settings.TOOLSPELL_OTLP_PROTOCOL.pipe(
    Config.withDefault(DEFAULT_OBSERVABILITY.otlpProtocol),
  ),
  otlpHeaders: Config.option(settings.TOOLSPELL_OTLP_HEADERS),
  otlpExportInterval: settings.TOOLSPELL_OTLP_EXPORT_INTERVAL_MS.pipe(
    Config.map(Duration.millis),
    Config.withDefault(DEFAULT_OBSERVABILITY.otlpExportInterval),
  ),
});

/** Where a home's server writes its spans. */
const traceFilePath = (stateDir: string) => NodePath.join(stateDir, "logs", "server.trace.ndjson");

export interface ServerConfigShape {
  readonly version: string;
  /** `desktop` when the desktop app launched this server; it decides the auth policy. */
  readonly mode: "web" | "desktop";
  /** Base data directory. Runtime state lives below `<homeDir>/userdata`. */
  readonly homeDir: string;
  readonly stateDir: string;
  readonly databasePath: string;
  /** Keys that must not travel with a copy of the database, such as the session signing key. */
  readonly secretsDir: string;
  readonly host: string;
  readonly port: number;
  /** Origin the user opens in a browser; differs from the server's in dev, where Vite serves it. */
  readonly webOrigin: string;
  /** Built web client to serve. Absent in dev, where Vite serves it. */
  readonly staticDir: Option.Option<string>;
  /** The web origin when another server, such as dev's Vite, serves the client. */
  readonly devWebOrigin: Option.Option<string>;
  /** Further browser origins trusted like the web origin, such as a tailnet name for Vite. */
  readonly devAllowedOrigins: ReadonlyArray<string>;
  /** Admin bootstrap token handed over by a launcher such as the desktop app. */
  readonly bootstrapToken: Option.Option<Redacted.Redacted<string>>;
  /** The launcher's secret that bootstrap tokens are derived from, per time window. */
  readonly bootstrapSecret: Option.Option<Redacted.Redacted<string>>;
  /** Cookies do not isolate ports, so servers sharing a host need distinct cookie names. */
  readonly sessionCookieName: string;
  /** Set when the web origin is HTTPS, such as behind a TLS proxy. */
  readonly secureCookies: boolean;
  readonly traceFilePath: string;
  readonly observability: ObservabilitySettings;
}

export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()(
  "toolspell/config/ServerConfig",
) {}

export interface ServerConfigInput {
  readonly version: string;
  readonly mode: "web" | "desktop";
  readonly homeDir: string;
  readonly host: string;
  readonly port: number;
  readonly webOrigin: Option.Option<string>;
  readonly staticDir: Option.Option<string>;
  readonly devAllowedOrigins: ReadonlyArray<string>;
  readonly bootstrapToken: Option.Option<Redacted.Redacted<string>>;
  readonly bootstrapSecret: Option.Option<Redacted.Redacted<string>>;
  readonly observability?: ObservabilitySettings;
}

/**
 * The checkout root when `moduleDir` is `apps/server/src` (source) or `apps/server/dist` (a local
 * build) of a git clone or worktree. An install, even inside another git project, is neither.
 */
export const findCheckout = (moduleDir: string) => {
  const root = NodePath.resolve(moduleDir, "..", "..", "..");
  const serverDir = NodePath.relative(root, NodePath.dirname(moduleDir));
  return serverDir === NodePath.join("apps", "server") &&
    NodeFS.existsSync(NodePath.join(root, ".git"))
    ? root
    : undefined;
};

/** Where this server module finds the OS account's home and its checkout. */
export const serverHomeHost: HomeHost = {
  homedir: NodeOS.homedir,
  platform: process.platform,
  checkout: () => findCheckout(import.meta.dirname),
};

/** In a checkout, its `.env` fills in what the environment leaves unset. An install reads none. */
export const envProvider = Effect.fn("ServerConfig.envProvider")(function* (
  checkout: string | undefined,
  env: ConfigProvider.ConfigProvider = ConfigProvider.fromEnv(),
) {
  if (checkout === undefined) return env;
  const path = yield* Path.Path;
  return yield* ConfigProvider.fromDotEnv({ path: path.join(checkout, ".env") }).pipe(
    Effect.map((dotEnv) => ConfigProvider.orElse(env, settingsOnly(dotEnv))),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(env)),
  );
});

const make = Effect.fn("ServerConfig.make")(function* (input: ServerConfigInput) {
  const path = yield* Path.Path;
  const homeDir = path.resolve(input.homeDir);
  const stateDir = homeStateDir(homeDir);
  const displayHost = input.host === "0.0.0.0" || input.host === "::" ? "localhost" : input.host;
  const webOrigin = Option.getOrElse(input.webOrigin, () => `http://${displayHost}:${input.port}`);
  return ServerConfig.of({
    version: input.version,
    mode: input.mode,
    homeDir,
    stateDir,
    databasePath: path.join(stateDir, "state.sqlite"),
    secretsDir: path.join(stateDir, "secrets"),
    host: input.host,
    port: input.port,
    webOrigin,
    staticDir: input.staticDir,
    devWebOrigin: Option.isSome(input.staticDir) ? Option.none() : input.webOrigin,
    devAllowedOrigins: input.devAllowedOrigins,
    bootstrapToken: input.bootstrapToken,
    bootstrapSecret: input.bootstrapSecret,
    sessionCookieName: `toolspell_session_${(Hash.string(stateDir) >>> 0).toString(36)}`,
    secureCookies: webOrigin.startsWith("https:"),
    traceFilePath: traceFilePath(stateDir),
    observability: input.observability ?? DEFAULT_OBSERVABILITY,
  });
});

export const layer = (input: ServerConfigInput) => Layer.effect(ServerConfig, make(input));

/** For tests: an in-memory database and no network listener. */
export const layerTest = (overrides: Partial<ServerConfigShape> = {}) =>
  Layer.succeed(
    ServerConfig,
    ServerConfig.of({
      version: "0.0.0-test",
      mode: "web",
      homeDir: "/tmp/toolspell-test",
      stateDir: "/tmp/toolspell-test/userdata",
      databasePath: ":memory:",
      secretsDir: "/tmp/toolspell-test/userdata/secrets",
      host: "127.0.0.1",
      port: 0,
      webOrigin: "http://localhost:0",
      staticDir: Option.none(),
      devWebOrigin: Option.none(),
      devAllowedOrigins: [],
      bootstrapToken: Option.none(),
      bootstrapSecret: Option.none(),
      sessionCookieName: "toolspell_session_test",
      secureCookies: false,
      traceFilePath: "/tmp/toolspell-test/userdata/logs/server.trace.ndjson",
      observability: DEFAULT_OBSERVABILITY,
      ...overrides,
    }),
  );
