import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ALL_AUTH_SCOPES, STANDARD_AUTH_SCOPES } from "@toolspell/contracts";
import { settings } from "@toolspell/shared/config";
import * as HostProcess from "@toolspell/shared/HostProcess";
import { resolveHomeDir } from "@toolspell/shared/runtimeState";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { Command, Flag } from "effect/cli";

import packageJson from "../package.json" with { type: "json" };
import { AuthStore } from "./auth/AuthStore.ts";
import { announceReady, readDesktopBootstrap } from "./bootstrap.ts";
import * as ServerConfig from "./config.ts";
import { endWithLauncher } from "./lifeline.ts";
import * as RuntimeState from "./persistence/RuntimeState.ts";
import * as FakeRunner from "./runners/FakeRunner.ts";
import * as Server from "./server.ts";

const DEFAULT_PORT = 3883;

const homeDirFlag = Flag.String("home-dir").pipe(
  Flag.withDescription(
    "Data directory (default ~/.toolspell, or the checkout's .toolspell when run from source). Runtime state lives in its userdata.",
  ),
  Flag.withFallbackConfig(settings.TOOLSPELL_HOME),
  Flag.optional,
);
const webOriginFlag = Flag.String("web-origin").pipe(
  Flag.withDescription("Origin the browser opens, for printed links. Defaults to this server."),
  Flag.withFallbackConfig(settings.TOOLSPELL_WEB_URL.pipe(Config.map((url) => url.origin))),
  Flag.optional,
);
const portFlag = Flag.Int("port").pipe(
  Flag.withDescription("Port for HTTP and WebSocket."),
  Flag.withFallbackConfig(settings.TOOLSPELL_PORT),
  Flag.withDefault(DEFAULT_PORT),
);
const hostFlag = Flag.String("host").pipe(
  Flag.withDescription(
    "Interface to bind. Use 0.0.0.0 or a tailnet IP to reach it from other devices.",
  ),
  Flag.withFallbackConfig(settings.TOOLSPELL_HOST),
  Flag.withDefault("127.0.0.1"),
);
const bootstrapFdFlag = Flag.Int("bootstrap-fd").pipe(
  Flag.withDescription(
    "Read the launch settings from this inherited file descriptor. Set by the desktop app.",
  ),
  Flag.optional,
);

/** A production build ships the web client beside the server bundle. */
const bundledClientDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(import.meta.dirname, "client");
  return (yield* fs.exists(path.join(dir, "index.html")).pipe(Effect.orElseSucceed(() => false)))
    ? Option.some(dir)
    : Option.none<string>();
});

const serverHomeDir = (flag: Option.Option<string>) =>
  resolveHomeDir(Option.getOrUndefined(flag), ServerConfig.serverHomeHost);

const pairCommand = Command.make(
  "pair",
  {
    homeDir: homeDirFlag,
    admin: Flag.Boolean("admin").pipe(
      Flag.withDescription("Also allow managing access (pairing devices, revoking sessions)."),
      Flag.withDefault(false),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      // Before storage opens, so pair never creates or migrates a home no server uses.
      const server = yield* RuntimeState.findRunning();
      const grant = yield* Effect.gen(function* () {
        const auth = yield* AuthStore;
        return yield* auth.createPairingGrant(flags.admin ? ALL_AUTH_SCOPES : STANDARD_AUTH_SCOPES);
      }).pipe(Effect.provide(Server.layerAuth));
      yield* Console.log(`pairingUrl: ${server.webOrigin}/pair#token=${grant.token}`);
    }).pipe(
      Effect.provide(
        ServerConfig.layer({
          version: packageJson.version,
          homeDir: serverHomeDir(flags.homeDir),
          // Only the home matters here; the running server's file has its origins.
          host: "127.0.0.1",
          port: 0,
          webOrigin: Option.none(),
          staticDir: Option.none(),
          bootstrapToken: Option.none(),
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "Print a one-time link that pairs another browser or device with the running server.",
  ),
);

const serverCommand = Command.make(
  "toolspell",
  {
    homeDir: homeDirFlag,
    webOrigin: webOriginFlag,
    port: portFlag,
    host: hostFlag,
    bootstrapFd: bootstrapFdFlag,
  },
  (flags) =>
    Effect.gen(function* () {
      // The launcher's message is the one source for what it decides; its env and the checkout's
      // `.env` may name another port or home.
      const bootstrap = yield* Effect.transposeOption(
        Option.map(flags.bootstrapFd, readDesktopBootstrap),
      );
      const launched = Option.getOrUndefined(bootstrap);
      const config = ServerConfig.layer({
        version: packageJson.version,
        homeDir: serverHomeDir(
          launched?.home === undefined ? flags.homeDir : Option.some(launched.home),
        ),
        host: launched?.host ?? flags.host,
        port: launched?.port ?? flags.port,
        webOrigin: flags.webOrigin,
        staticDir: yield* bundledClientDir,
        bootstrapToken: Option.map(bootstrap, ({ bootstrapToken }) =>
          Redacted.make(bootstrapToken),
        ),
      });
      // A child that inherited it would run an Electron app as plain Node.
      const env = yield* HostProcess.Environment;
      yield* Effect.sync(() => delete env.ELECTRON_RUN_AS_NODE);
      const server = Layer.launch(
        Server.layer(
          FakeRunner.layer(),
          announceReady(Option.map(bootstrap, ({ readyFd }) => readyFd)),
        ).pipe(Layer.provide(config)),
      );
      return yield* launched?.exitWithStdin === true ? endWithLauncher(server) : server;
    }),
).pipe(
  Command.withDescription("Run the Toolspell server."),
  Command.withSubcommands([pairCommand]),
);

// Logs go to stdout and stderr, which may be a closed launcher pipe or a full disk. Node raises a
// failed write as an unhandled error that kills the server mid-shutdown, so drop the line instead.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

// Exit codes: 0 when the launcher closed stdin, 130 after a signal, 1 on a failure or a hung
// shutdown after stdin closed, and SERVER_EXIT_CODE_HOME_IN_USE (78, in
// @toolspell/contracts/desktop) when another server holds the home. Restarting cannot fix 78, so
// launchers such as the desktop app report it instead.
Command.run(serverCommand, { version: packageJson.version }).pipe(
  Effect.provide(
    ConfigProvider.layer(
      ServerConfig.envProvider(ServerConfig.findCheckout(import.meta.dirname)),
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  ),
  NodeRuntime.runMain,
);
