// @effect-diagnostics nodeBuiltinImport:off - checkout detection reads a real directory tree.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { launch } from "@toolspell/shared/config";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { envProvider, findCheckout } from "./config.ts";

describe("findCheckout", () => {
  it("finds a clone or worktree three levels above the server module, never an install", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-checkout-"));
    const clone = NodePath.join(root, "clone");
    const worktree = NodePath.join(root, "worktree");
    const project = NodePath.join(root, "project");
    NodeFS.mkdirSync(NodePath.join(clone, ".git"), { recursive: true });
    NodeFS.mkdirSync(worktree);
    NodeFS.writeFileSync(NodePath.join(worktree, ".git"), "gitdir: /elsewhere/.git/worktrees/w\n");
    NodeFS.mkdirSync(NodePath.join(project, ".git"), { recursive: true });

    assert.strictEqual(findCheckout(NodePath.join(clone, "apps", "server", "src")), clone);
    assert.strictEqual(findCheckout(NodePath.join(worktree, "apps", "server", "dist")), worktree);
    // npm installs a dependency three levels below a git project too.
    assert.strictEqual(
      findCheckout(NodePath.join(project, "node_modules", "toolspell", "dist")),
      undefined,
    );
    assert.strictEqual(findCheckout(NodePath.join(root, "packaged", "server")), undefined);
    NodeFS.rmSync(root, { recursive: true, force: true });
  });
});

describe("envProvider", () => {
  it.effect("lets the environment win over a checkout's .env, which fills in settings only", () =>
    Effect.gen(function* () {
      const checkout = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-dotenv-"));
      const empty = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-dotenv-"));
      NodeFS.writeFileSync(
        NodePath.join(checkout, ".env"),
        "TOOLSPELL_HOST=file\nTOOLSPELL_PORT=4000\nTOOLSPELL_DESKTOP_MODE=background\n",
      );
      const env = ConfigProvider.fromEnv({ env: { TOOLSPELL_HOST: "env" } });
      const read = Effect.fnUntraced(function* (dir: string | undefined) {
        const provider = yield* envProvider(dir, env);
        return yield* Config.all([
          Config.String("TOOLSPELL_HOST"),
          Config.Port("TOOLSPELL_PORT").pipe(Config.withDefault(3883)),
          launch.TOOLSPELL_DESKTOP_MODE.pipe(Config.option, Config.map(Option.isSome)),
        ]).parse(provider);
      });

      assert.deepStrictEqual(yield* read(checkout), ["env", 4000, false]);
      assert.deepStrictEqual(yield* read(empty), ["env", 3883, false]);
      assert.deepStrictEqual(yield* read(undefined), ["env", 3883, false]);
      NodeFS.rmSync(checkout, { recursive: true, force: true });
      NodeFS.rmSync(empty, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
