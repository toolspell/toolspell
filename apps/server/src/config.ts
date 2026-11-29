// @effect-diagnostics nodeBuiltinImport:off - the OS account's home and the checkout are read before any Effect runtime.
import { settingsOnly } from "@toolspell/contracts/config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface ServerConfigShape {
  readonly version: string;
  /** Base data directory. Runtime state lives below `<homeDir>/userdata`. */
  readonly homeDir: string;
  readonly stateDir: string;
  readonly databasePath: string;
  readonly host: string;
  readonly port: number;
  /** Origin the user opens in a browser; differs from the server's in dev, where Vite serves it. */
  readonly webOrigin: string;
  /** Built web client to serve. Absent in dev, where Vite serves it. */
  readonly staticDir: Option.Option<string>;
  /** One-time admin pairing token handed over by a launcher such as the desktop app. */
  readonly bootstrapToken: Option.Option<Redacted.Redacted<string>>;
  /** Cookies do not isolate ports, so servers sharing a host need distinct cookie names. */
  readonly sessionCookieName: string;
  /** Set when the web origin is HTTPS, such as behind a TLS proxy. */
  readonly secureCookies: boolean;
}

export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()(
  "toolspell/config/ServerConfig",
) {}

export interface ServerConfigInput {
  readonly version: string;
  readonly homeDir: string;
  readonly host: string;
  readonly port: number;
  readonly webOrigin: Option.Option<string>;
  readonly staticDir: Option.Option<string>;
  readonly bootstrapToken: Option.Option<Redacted.Redacted<string>>;
}

export interface HomeHost {
  /** Lazy: without HOME and a passwd entry (some containers) it throws, and a flag needs none. */
  readonly homedir: () => string;
  readonly platform: NodeJS.Platform;
  /** The source checkout this server runs from, or `undefined` for an installed build. */
  readonly checkout: () => string | undefined;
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

const nodeHost: HomeHost = {
  homedir: NodeOS.homedir,
  platform: process.platform,
  checkout: () => findCheckout(import.meta.dirname),
};

/**
 * The `--home-dir` flag with a leading `~` expanded. Without one, a checkout uses its own dev home
 * (as `vp run dev` does), so running it from source can never open the live `~/.toolspell`. The
 * OS account's home, not `HOME`: Windows keeps it in USERPROFILE, and some services run without HOME.
 */
export const resolveHomeDir = (flag: string | undefined, host: HomeHost = nodeHost) => {
  const path = host.platform === "win32" ? NodePath.win32 : NodePath.posix;
  const raw = flag?.trim() ?? "";
  if (raw === "") return path.join(host.checkout() ?? host.homedir(), ".toolspell");
  if (raw === "~") return host.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(host.homedir(), raw.slice(2));
  return raw;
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
  const stateDir = path.join(homeDir, "userdata");
  const displayHost = input.host === "0.0.0.0" || input.host === "::" ? "localhost" : input.host;
  const webOrigin = Option.getOrElse(input.webOrigin, () => `http://${displayHost}:${input.port}`);
  return ServerConfig.of({
    version: input.version,
    homeDir,
    stateDir,
    databasePath: path.join(stateDir, "state.sqlite"),
    host: input.host,
    port: input.port,
    webOrigin,
    staticDir: input.staticDir,
    bootstrapToken: input.bootstrapToken,
    sessionCookieName: `toolspell_session_${(Hash.string(stateDir) >>> 0).toString(36)}`,
    secureCookies: webOrigin.startsWith("https:"),
  });
});

export const layer = (input: ServerConfigInput) => Layer.effect(ServerConfig, make(input));

/** For tests: an in-memory database and no network listener. */
export const layerTest = (overrides: Partial<ServerConfigShape> = {}) =>
  Layer.succeed(
    ServerConfig,
    ServerConfig.of({
      version: "0.0.0-test",
      homeDir: "/tmp/toolspell-test",
      stateDir: "/tmp/toolspell-test/userdata",
      databasePath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      webOrigin: "http://localhost:0",
      staticDir: Option.none(),
      bootstrapToken: Option.none(),
      sessionCookieName: "toolspell_session_test",
      secureCookies: false,
      ...overrides,
    }),
  );
