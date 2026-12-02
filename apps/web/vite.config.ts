// @effect-diagnostics nodeBuiltinImport:off -- Vite config runs before any Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { DEV_WEB_PROOF_PATH } from "@toolspell/contracts/desktop";
import { launch, optional, readEnv, settings } from "@toolspell/shared/config";
import * as DevWebProof from "@toolspell/shared/devWebProof";
import react from "@vitejs/plugin-react";
import * as Config from "effect/Config";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { defineConfig, mergeConfig, type Plugin } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";

import baseConfig from "../../vite.config.ts";
import packageJson from "./package.json" with { type: "json" };

// Workspace cache configuration is invalid on a package config. The root's test projects route
// repo-root runs to package configs, this one included; inheriting them would nest projects.
const { run: _rootRunConfig, test: rootTestConfig, ...basePackageConfig } = baseConfig;
const { projects: _rootTestProjects, ...baseTestConfig } = rootTestConfig ?? {};

/** Where the dev runner binds Vite for dev:desktop unless --host names another interface. */
const DESKTOP_WEB_HOST = "127.0.0.1";

// Dev is single-origin: the browser only talks to Vite, which proxies these to the
// server. Never bake a server URL into the bundle; remote browsers would break.
const PROXIED_PREFIXES = ["/api", "/oauth", "/ws", "/health", "/.well-known/toolspell"];

const env = readEnv(
  Config.all({
    serverPort: settings.TOOLSPELL_PORT.pipe(Config.withDefault(3883)),
    webPort: Config.Port("PORT").pipe(Config.withDefault(5733)),
    webHost: optional(launch.TOOLSPELL_WEB_HOST),
    devWebSecret: optional(launch.TOOLSPELL_DEV_WEB_SECRET),
    renderReportDir: optional(launch.TOOLSPELL_RENDER_REPORT_DIR),
  }),
);

const unitTestProject = {
  extends: true,
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.browser.test.{ts,tsx}"],
  },
} satisfies TestProjectInlineConfiguration;

// Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under the inherited strictPort.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

const browserTestProject = {
  extends: true,
  // Pre-bundled up front: a dependency Vite first sees mid-run reloads the page, which can fail
  // the run or load React twice. Add what new browser tests and lazy routes import.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "react",
      "react-dom/client",
      "@tanstack/react-router",
      "@effect/atom-react",
      "@base-ui/react/alert-dialog",
      "@base-ui/react/button",
      "@base-ui/react/input",
      "@base-ui/react/merge-props",
      "@base-ui/react/progress",
      "@base-ui/react/separator",
      "@base-ui/react/toast",
      "@base-ui/react/use-render",
      "class-variance-authority",
      "cn",
      "lucide-react",
      "effect/Array",
      "effect/Cause",
      "effect/Clock",
      "effect/Config",
      "effect/ConfigProvider",
      "effect/Context",
      "effect/Deferred",
      "effect/Duration",
      "effect/Effect",
      "effect/Equal",
      "effect/Exit",
      "effect/Fiber",
      "effect/Layer",
      "effect/Option",
      "effect/Predicate",
      "effect/Queue",
      "effect/Random",
      "effect/Redacted",
      "effect/Record",
      "effect/Ref",
      "effect/Result",
      "effect/Schedule",
      "effect/Schema",
      "effect/SchemaGetter",
      "effect/SchemaTransformation",
      "effect/Scope",
      "effect/Semaphore",
      "effect/Stream",
      "effect/SubscriptionRef",
      "effect/Tracer",
      "effect/encoding/Hex",
      "effect/http",
      "effect/http-api/HttpApi",
      "effect/http-api/HttpApiBuilder",
      "effect/http-api/HttpApiClient",
      "effect/http-api/HttpApiEndpoint",
      "effect/http-api/HttpApiGroup",
      "effect/http-api/HttpApiMiddleware",
      "effect/http-api/HttpApiSchema",
      "effect/net/NetAddress",
      "effect/observability/OtlpExporter",
      "effect/observability/OtlpSerialization",
      "effect/observability/OtlpTracer",
      "effect/persistence/KeyValueStore",
      "effect/reactivity/AsyncResult",
      "effect/reactivity/Atom",
      "effect/reactivity/AtomRegistry",
      "effect/rpc/Rpc",
      "effect/rpc/RpcClient",
      "effect/rpc/RpcGroup",
      "effect/rpc/RpcMiddleware",
      "effect/rpc/RpcSerialization",
      "effect/rpc/RpcServer",
      "effect/socket/Socket",
      "effect/socket/SocketServer",
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: ["./test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

// Render scenarios count React renders and assert their budgets in the web test script.
// scripts/render-metrics.ts sets TOOLSPELL_RENDER_REPORT_DIR to collect each scenario's counts.
const renderScenariosProject = {
  ...browserTestProject,
  test: {
    ...browserTestProject.test,
    name: "renders",
    include: ["test/*.renders.tsx"],
    setupFiles: ["./test/renderCounter.ts", ...browserTestProject.test.setupFiles],
    browser: {
      ...browserTestProject.test.browser,
      // Vitest names each instance in place, so a shared array would clash with the browser project.
      instances: [{ browser: "chromium" }],
      commands: {
        ...browserTestProject.test.browser.commands,
        writeRenderReport: async (_context, scenario: string, json: string) => {
          const directory = env.renderReportDir;
          if (directory !== undefined)
            await NodeFSP.writeFile(`${directory}/${scenario}.json`, json);
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

// dev:desktop's window scheme forwards to this server only after it answers a fresh challenge with
// the dev runner's secret, the proof apps/desktop/src/backend/readiness.ts checks.
function devProofPlugin(): Plugin {
  return {
    name: "toolspell:dev-proof",
    apply: "serve",
    configureServer(server) {
      const secret = env.devWebSecret;
      if (secret === undefined) return;
      const macLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
      server.middlewares.use(DEV_WEB_PROOF_PATH, (request, response, next) => {
        const challenge = new URL(request.url ?? "/", "http://vite").searchParams.get(
          DevWebProof.DEV_WEB_CHALLENGE_PARAM,
        );
        response.setHeader("cache-control", "no-store");
        if (!challenge || challenge.length > DevWebProof.DEV_WEB_CHALLENGE_MAX_LENGTH) {
          response.statusCode = 404;
          response.end();
          return;
        }
        Effect.runPromise(
          DevWebProof.derive(Redacted.value(secret), challenge).pipe(Effect.provide(macLayer)),
        ).then((proof) => response.end(proof), next);
      });
    },
  };
}

// Adapted from T3 Code (MIT). A static import cycle between chunks can run a chunk before the
// values it imports exist, which blanks the app at boot. Fail the build instead of shipping it.
function chunkCycleGuardPlugin(): Plugin {
  return {
    name: "toolspell:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: ReadonlyArray<string>) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) {
          this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`);
        }
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

const appConfig = mergeConfig(
  { ...basePackageConfig, test: baseTestConfig },
  defineConfig({
    plugins: [
      tanstackRouter({ target: "react", autoCodeSplitting: true }),
      react({ compiler: true }),
      tailwindcss(),
      chunkCycleGuardPlugin(),
      devProofPlugin(),
    ],
    // Adapted from T3 Code (MIT): apps/web/vite.config.ts. The server reports its own manifest's.
    define: { "import.meta.env.APP_VERSION": JSON.stringify(packageJson.version) },
    resolve: {
      alias: { "~": new URL("./src", import.meta.url).pathname },
    },
    server: {
      port: env.webPort,
      strictPort: true,
      // The dev runner sets the host: --host for other devices, 127.0.0.1 for the desktop window.
      // The server stays on loopback.
      ...(env.webHost === undefined ? {} : { host: env.webHost }),
      // Adapted from T3 Code (MIT). dev:desktop's window runs on its own scheme, so the HMR client
      // cannot find Vite from the page's origin and gets Vite's address, which the window's policy
      // allows. Only while Vite listens on loopback alone: then every browser that reaches it is on
      // this machine. With --host, browsers elsewhere derive it from their page instead.
      ...(env.devWebSecret !== undefined && env.webHost === DESKTOP_WEB_HOST
        ? { hmr: { protocol: "ws", host: DESKTOP_WEB_HOST, clientPort: env.webPort } }
        : {}),
      proxy: Object.fromEntries(
        PROXIED_PREFIXES.map((prefix) => [
          prefix,
          { target: `http://127.0.0.1:${env.serverPort}`, ws: prefix === "/ws" },
        ]),
      ),
    },
    test: {
      projects: [
        defineProject(unitTestProject),
        defineProject(browserTestProject),
        defineProject(renderScenariosProject),
      ],
    },
  }),
);

// Adapted from T3 Code (MIT). Each channel serves the same public URLs.
export default defineConfig(({ command, mode }) => {
  const channel = command === "serve" ? "dev" : mode === "nightly" ? "nightly" : "prod";
  const publicDir = NodeURL.fileURLToPath(new URL(`../../assets/${channel}/web`, import.meta.url));
  return { ...appConfig, publicDir };
});
