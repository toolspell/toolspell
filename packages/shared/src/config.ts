import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const HttpUrl = Schema.URL.check(
  Schema.makeFilter(
    (url) =>
      url.protocol === "http:" || url.protocol === "https:" || "Expected an http or https URL",
  ),
);

const AtLeastOne = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const NonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const atLeastOne = (name: string) => Config.schema(AtLeastOne, name);
const nonNegative = (name: string) => Config.schema(NonNegative, name);
const httpUrl = (name: string) => Config.schema(HttpUrl, name);

type Definitions = Record<string, (name: string) => Config.Config<unknown>>;

const toConfigs = <D extends Definitions>(definitions: D) =>
  Object.fromEntries(Object.entries(definitions).map(([name, define]) => [name, define(name)])) as {
    readonly [Name in keyof D]: ReturnType<D[Name]>;
  };

/** What a person may set. `.env.example` lists exactly these. */
const SETTINGS = {
  TOOLSPELL_HOME: Config.String,
  TOOLSPELL_HOST: Config.String,
  TOOLSPELL_PORT: Config.Port,
  TOOLSPELL_WEB_URL: httpUrl,
  TOOLSPELL_DEV_ALLOWED_ORIGINS: Config.String,
  TOOLSPELL_LOG_LEVEL: Config.LogLevel,
  TOOLSPELL_TRACE_MIN_LEVEL: Config.LogLevel,
  TOOLSPELL_TRACE_MAX_BYTES: atLeastOne,
  TOOLSPELL_TRACE_MAX_FILES: atLeastOne,
  TOOLSPELL_TRACE_BATCH_WINDOW_MS: atLeastOne,
  TOOLSPELL_OTLP_TRACES_URL: httpUrl,
  TOOLSPELL_OTLP_METRICS_URL: httpUrl,
  TOOLSPELL_OTLP_LOGS_URL: httpUrl,
  TOOLSPELL_OTLP_PROTOCOL: (name: string) =>
    Config.schema(Schema.Literals(["http/json", "http/protobuf"]), name),
  // Collectors take their API key in a header, so the value is a secret even if the name is not.
  TOOLSPELL_OTLP_HEADERS: Config.Redacted,
  TOOLSPELL_OTLP_EXPORT_INTERVAL_MS: atLeastOne,
  TOOLSPELL_PORT_OFFSET: nonNegative,
  TOOLSPELL_DEV_INSTANCE: Config.String,
  TOOLSPELL_DEV_MEMORY_LIMIT_GB: nonNegative,
  TOOLSPELL_TOOLS_DIR: Config.String,
} satisfies Definitions;

/** What a launcher sets for the one process it starts. Nobody sets these by hand. */
const LAUNCH = {
  TOOLSPELL_DESKTOP_EXIT_WITH_STDIN: Config.Boolean,
  TOOLSPELL_DESKTOP_MODE: Config.String,
  TOOLSPELL_DESKTOP_CDP_PORT: Config.Port,
  TOOLSPELL_DEV_WEB_SECRET: Config.Redacted,
  TOOLSPELL_WEB_HOST: Config.String,
  TOOLSPELL_RENDER_REPORT_DIR: Config.String,
  TOOLSPELL_CACHED_TESTS: Config.String,
} satisfies Definitions;

export const settings = toConfigs(SETTINGS);
export const SETTING_NAMES: ReadonlyArray<string> = Object.keys(SETTINGS);

const settingNames = new Set(SETTING_NAMES);

/** A `.env` may fill in settings only; launch values come from the launcher alone. */
export const settingsOnly = (provider: ConfigProvider.ConfigProvider) =>
  ConfigProvider.make((path) =>
    path.length === 1 && settingNames.has(String(path[0])) ? provider.load(path) : Effect.undefined,
  );
export const launch = toConfigs(LAUNCH);
export const CONFIG_NAMES: ReadonlySet<string> = new Set([
  ...SETTING_NAMES,
  ...Object.keys(LAUNCH),
]);

/** For plain code outside Effect: an absent value reads as `undefined`. */
export const optional = <A>(config: Config.Config<A>) =>
  config.pipe(Config.option, Config.map(Option.getOrUndefined));

/**
 * Reads env once, outside Effect. `dotEnv` is the text of a checkout's `.env`, which fills in what
 * the environment leaves unset. A bad value throws one readable error.
 */
export const readEnv = <A>(config: Config.Config<A>, dotEnv?: string) => {
  const env = ConfigProvider.fromEnv();
  const provider =
    dotEnv === undefined
      ? env
      : ConfigProvider.orElse(env, settingsOnly(ConfigProvider.fromDotEnvContents(dotEnv)));
  const result = Effect.runSync(Effect.result(config.parse(provider)));
  if (Result.isSuccess(result)) return result.success;
  throw new Error(`Invalid environment: ${result.failure.message}`);
};

const SECRET_SEGMENTS = new Set([
  "SECRET",
  "SECRETS",
  "TOKEN",
  "TOKENS",
  "PASSWORD",
  "PASSWD",
  "PASSPHRASE",
  "CREDENTIAL",
  "CREDENTIALS",
  "APIKEY",
  "KEY",
]);

// Names that point at a secret rather than hold one, such as TLS_KEY_FILE or AWS_ACCESS_KEY_ID.
const REFERENCE_SUFFIXES = new Set(["FILE", "PATH", "DIR", "URL", "ID", "TTL", "FD"]);

export const isSecretName = (name: string) => {
  const segments = name.toUpperCase().split(/[_.-]/u);
  return (
    !REFERENCE_SUFFIXES.has(segments.at(-1) ?? "") &&
    segments.some((segment) => SECRET_SEGMENTS.has(segment))
  );
};
