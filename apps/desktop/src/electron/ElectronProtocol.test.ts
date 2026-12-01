// Adapted from T3 Code (MIT): apps/desktop/src/electron/ElectronProtocol.test.ts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach, vi } from "vite-plus/test";

const { handleMock, netFetchMock, unhandleMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  netFetchMock: vi.fn(),
  unhandleMock: vi.fn(),
}));

vi.mock("electron", () => ({
  net: { fetch: netFetchMock },
  protocol: { handle: handleMock, unhandle: unhandleMock },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

const BACKEND = "http://127.0.0.1:3884";
const VITE = "http://127.0.0.1:5733";
const LOG_PATH = "/logs/desktop.log";
// The hash a browser computes for each script, as in packages/shared's tests.
const BOOT_HASH = "'sha256-HWJmK22GE8bxWlhwDDLrv+tra1MCoS4w8uHujufVXjs='";
const PREAMBLE_HASH = "'sha256-IPXVvassB8MuaOzz4dbd/PjQIX5r16/kB0CN9qZZ3F8='";
const PREAMBLE = `import RefreshRuntime from "/@react-refresh";\nRefreshRuntime.injectIntoGlobalHook(window);`;

const layerTest = Layer.merge(
  ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer)),
  NodeServices.layer,
);

/** Registers the scheme and answers requests through the handler Electron would call. */
const register = (input: ElectronProtocol.DesktopProtocolRegistrationInput) =>
  Effect.gen(function* () {
    let handler: ((request: Request) => Promise<Response>) | undefined;
    handleMock.mockImplementation((_scheme, next) => {
      handler = next;
    });
    const protocol = yield* ElectronProtocol.ElectronProtocol;
    yield* protocol.registerDesktopProtocol(input);
    return (path: string, init?: RequestInit) =>
      Effect.promise(async () => {
        const response = await handler!(new Request(`${input.scheme}://app${path}`, init));
        return { response, text: await response.text() };
      });
  });

const page = { headers: { accept: "text/html" } };

describe("ElectronProtocol", () => {
  beforeEach(() => {
    handleMock.mockReset();
    netFetchMock.mockReset();
    unhandleMock.mockReset();
  });

  it.effect("serves the built client from its directory, and nothing outside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped();
      const root = path.join(outside, "client");
      yield* fs.makeDirectory(path.join(root, "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(outside, "secret.txt"), "secret");
      yield* fs.writeFileString(
        path.join(root, "index.html"),
        '<!doctype html><script>\r\n  boot();\r\n</script><script type="module" src="/assets/index-Bx3_k9-Q.js"></script>',
      );
      yield* fs.writeFileString(path.join(root, "assets", "index-Bx3_k9-Q.js"), "export {};");
      yield* fs.writeFileString(path.join(root, "favicon.ico"), "icon");
      yield* fs.symlink(path.join(outside, "secret.txt"), path.join(root, "leak.txt"));
      yield* fs.symlink(outside, path.join(root, "linked"));
      const request = yield* register({
        scheme: "toolspell",
        source: { _tag: "Assets", directory: root },
        environmentOrigins: [BACKEND],
        logPath: LOG_PATH,
      });

      // A reload on a client route, dotted or deep ones too, gets the page with its policy, so the
      // window keeps browser history; the page is checked again each time.
      const routes = [
        "/",
        "/workspaces/abc",
        "/workspaces/abc/jobs?tab=log",
        "/jobs/job.with.dots",
      ];
      for (const route of routes) {
        const { response, text } = yield* request(route, page);
        assert.include(text, "boot();", route);
        assert.strictEqual(response.headers.get("content-type"), "text/html; charset=utf-8");
        assert.strictEqual(response.headers.get("cache-control"), "no-cache", route);
        const policy = response.headers.get("content-security-policy") ?? "";
        assert.include(policy, `script-src 'self' ${BOOT_HASH};`, route);
        assert.include(policy, `connect-src 'self' ${BACKEND} ws://127.0.0.1:3884;`, route);
      }

      const script = yield* request("/assets/index-Bx3_k9-Q.js?v=1");
      assert.strictEqual(script.text, "export {};");
      assert.strictEqual(
        script.response.headers.get("content-type"),
        "text/javascript; charset=utf-8",
      );
      assert.strictEqual(
        script.response.headers.get("cache-control"),
        "public, max-age=31536000, immutable",
      );
      assert.include(
        script.response.headers.get("content-security-policy") ?? "",
        "script-src 'self';",
      );
      const icon = yield* request("/favicon.ico");
      assert.strictEqual(icon.response.headers.get("content-type"), "image/x-icon");
      assert.strictEqual(icon.response.headers.get("cache-control"), "no-cache");
      const head = yield* request("/assets/index-Bx3_k9-Q.js", { method: "HEAD" });
      assert.strictEqual(head.response.status, 200);
      assert.strictEqual(head.text, "");

      const statuses = yield* Effect.forEach(
        [
          ["/missing.js", 404],
          // Encoded dot segments survive URL parsing and decode to a path out of the directory.
          ["/%2e%2e/secret.txt", 404],
          ["/..%2fsecret.txt", 404],
          ["/assets/%2e%2e%2f%2e%2e%2fsecret.txt", 404],
          ["/leak.txt", 404],
          ["/linked/secret.txt", 404],
          ["/%invalid", 400],
          ["/index.html%00.js", 400],
        ] as const,
        ([route, status]) =>
          Effect.map(request(route), ({ response }) => [route, response.status, status] as const),
      );
      for (const [route, actual, expected] of statuses) assert.strictEqual(actual, expected, route);
      assert.strictEqual((yield* request("/", { method: "POST" })).response.status, 405);
      assert.strictEqual(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { name: "without its directory", files: false },
    { name: "without index.html", files: true },
  ])("an install $name answers with one error page that names the log", ({ files }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped();
      const root = path.join(outside, "client");
      if (files) yield* fs.makeDirectory(root);
      const request = yield* register({
        scheme: "toolspell",
        source: { _tag: "Assets", directory: root },
        environmentOrigins: [BACKEND],
        logPath: LOG_PATH,
      });
      const { response, text } = yield* request("/settings", page);
      assert.strictEqual(response.status, 500);
      assert.include(text, `The full log is in ${LOG_PATH}.`);
      assert.strictEqual(
        response.headers.get("content-security-policy"),
        "default-src 'none'; style-src 'unsafe-inline'",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shows why the window could not load, escaped, on its own path", () =>
    Effect.gen(function* () {
      const request = yield* register({
        scheme: "toolspell-dev",
        source: { _tag: "DevServer", origin: VITE, prove: Effect.void },
        environmentOrigins: [BACKEND],
        logPath: LOG_PATH,
      });
      const failedUrl = ElectronProtocol.loadFailedUrl(true, "<b>ERR_FAILED</b> (-2)");
      const { response, text } = yield* request(failedUrl.slice("toolspell-dev://app".length));
      assert.include(text, "&#60;b&#62;ERR_FAILED&#60;/b&#62; (-2)");
      assert.include(text, `The full log is in ${LOG_PATH}.`);
      assert.include(text, '<a href="/">Try again</a>');
      assert.strictEqual(
        response.headers.get("content-security-policy"),
        "default-src 'none'; style-src 'unsafe-inline'",
      );
      assert.isTrue(ElectronProtocol.isLoadFailedUrl(failedUrl, true));
      assert.strictEqual(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("forwards nothing to a dev server that does not prove itself", () =>
    Effect.gen(function* () {
      const proofs = yield* Ref.make(0);
      const request = yield* register({
        scheme: "toolspell-dev",
        source: {
          _tag: "DevServer",
          origin: VITE,
          prove: Ref.update(proofs, (count) => count + 1).pipe(
            Effect.andThen(Effect.fail({ message: `${VITE} is not this checkout's Vite.` })),
          ),
        },
        environmentOrigins: [BACKEND],
        logPath: LOG_PATH,
      });
      const first = yield* request("/", page);
      assert.strictEqual(first.response.status, 502);
      assert.include(first.text, `${VITE} is not this checkout&#39;s Vite.`);
      // A later request, such as Try again, asks for a fresh proof.
      yield* request("/src/main.tsx");
      assert.strictEqual(yield* Ref.get(proofs), 2);
      assert.strictEqual(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("forwards to a proven dev server without this scheme's headers, then stops", () =>
    Effect.gen(function* () {
      const proofs = yield* Ref.make(0);
      // Vite answers a page request on any client route with index.html.
      netFetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
        new Headers(init.headers).get("accept") === "text/html"
          ? new Response(
              `<!doctype html><script type="module">${PREAMBLE}</script><script type="module" src="/@vite/client"></script>`,
              { headers: { "content-type": "text/html", "content-length": "999" } },
            )
          : new Response("export {};", { headers: { "content-type": "text/javascript" } }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const request = yield* register({
            scheme: "toolspell-dev",
            source: {
              _tag: "DevServer",
              origin: VITE,
              prove: Ref.update(proofs, (count) => count + 1),
            },
            environmentOrigins: [BACKEND],
            logPath: LOG_PATH,
          });
          const { response, text } = yield* request("/", {
            headers: {
              accept: "text/html",
              origin: "toolspell-dev://app",
              referer: "toolspell-dev://app/",
              "sec-fetch-site": "same-origin",
              "accept-encoding": "gzip",
            },
          });
          assert.include(text, "RefreshRuntime");
          assert.isNull(response.headers.get("content-length"));
          // Vite's refresh preamble runs by its hash; HMR and the server are reachable.
          const policy = response.headers.get("content-security-policy") ?? "";
          assert.include(policy, `script-src 'self' ${PREAMBLE_HASH};`);
          assert.include(
            policy,
            `connect-src 'self' ${BACKEND} ws://127.0.0.1:3884 ${VITE} ws://127.0.0.1:5733;`,
          );
          const reloaded = yield* request("/workspaces/abc?tab=log", page);
          assert.include(reloaded.text, "RefreshRuntime");
          assert.include(
            reloaded.response.headers.get("content-security-policy") ?? "",
            `script-src 'self' ${PREAMBLE_HASH};`,
          );
          const module = yield* request("/src/main.tsx?t=1");
          assert.strictEqual(module.text, "export {};");
          assert.include(
            module.response.headers.get("content-security-policy") ?? "",
            "script-src 'self';",
          );
          // A path with leading slashes cannot replace the configured host.
          yield* request("//example.com/src/main.tsx");
        }),
      );

      assert.strictEqual(yield* Ref.get(proofs), 1);
      assert.deepStrictEqual(
        netFetchMock.mock.calls.map((call) => call[0]),
        [
          `${VITE}/`,
          `${VITE}/workspaces/abc?tab=log`,
          `${VITE}/src/main.tsx?t=1`,
          `${VITE}//example.com/src/main.tsx`,
        ],
      );
      const forwarded = new Headers(netFetchMock.mock.calls[0]?.[1]?.headers);
      assert.strictEqual(forwarded.get("accept"), "text/html");
      for (const name of ["origin", "referer", "sec-fetch-site", "accept-encoding", "host"]) {
        assert.isNull(forwarded.get(name), name);
      }
      assert.deepStrictEqual(unhandleMock.mock.calls, [["toolspell-dev"]]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails the load while Vite is gone, and proves the next answer again", () =>
    Effect.gen(function* () {
      const proofs = yield* Ref.make(0);
      netFetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
      const request = yield* register({
        scheme: "toolspell-dev",
        source: {
          _tag: "DevServer",
          origin: VITE,
          prove: Ref.update(proofs, (count) => count + 1),
        },
        environmentOrigins: [BACKEND],
        logPath: LOG_PATH,
      });
      // A failed answer, which Electron reports as ERR_FAILED, so the window tries again. A POST,
      // which is never retried, finds Vite gone at once.
      const gone = yield* request("/__vite_ping", { method: "POST", body: "{}" });
      assert.strictEqual(gone.response.type, "error");
      assert.strictEqual(yield* Ref.get(proofs), 1);

      // Whatever answers on Vite's port next, such as another process, proves itself first.
      netFetchMock.mockImplementation(async () => new Response("export {};"));
      yield* request("/src/main.tsx");
      yield* request("/src/router.ts");
      assert.strictEqual(yield* Ref.get(proofs), 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "proves whatever answers a retry, so a listener that took Vite's port gets no say",
    () =>
      Effect.gen(function* () {
        const proofs = yield* Ref.make(0);
        netFetchMock
          .mockRejectedValueOnce(new Error("ECONNRESET"))
          .mockImplementation(async () => new Response("export {};"));
        const request = yield* register({
          scheme: "toolspell-dev",
          source: {
            _tag: "DevServer",
            origin: VITE,
            // Vite proves itself; what answers after the reset does not.
            prove: Ref.updateAndGet(proofs, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Effect.void
                  : Effect.fail({ message: `${VITE} is not this checkout's Vite.` }),
              ),
            ),
          },
          environmentOrigins: [BACKEND],
          logPath: LOG_PATH,
        });
        const fiber = yield* request("/src/main.tsx").pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const { response, text } = yield* Fiber.join(fiber);
        assert.strictEqual(response.status, 502);
        assert.include(text, "is not this checkout&#39;s Vite.");
        assert.strictEqual(yield* Ref.get(proofs), 2);
        assert.strictEqual(netFetchMock.mock.calls.length, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("answers no other host on the scheme", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, next) => {
        handler = next;
      });
      const protocol = yield* ElectronProtocol.ElectronProtocol;
      yield* protocol.registerDesktopProtocol({
        scheme: "toolspell-dev",
        source: { _tag: "DevServer", origin: VITE, prove: Effect.void },
        environmentOrigins: [BACKEND],
        logPath: LOG_PATH,
      });
      const response = yield* Effect.promise(() => handler!(new Request("toolspell-dev://other/")));
      assert.strictEqual(response.status, 404);
      assert.strictEqual(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(layerTest)),
  );
});
