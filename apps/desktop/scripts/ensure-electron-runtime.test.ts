// @effect-diagnostics nodeBuiltinImport:off - tests a plain Node script across real processes and lock directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { installOnce, reclaimDeadLock } from "./ensure-electron-runtime.ts";

// Installs once into `dir`; with HOLD set it keeps the lock until its stdin closes.
const CHILD = `
import * as NodeFS from "node:fs";
const { installOnce } = await import(process.env.SCRIPT);
const dir = process.env.DIR;
installOnce({
  lockDir: dir + "/lock",
  needsInstall: () => !NodeFS.existsSync(dir + "/done"),
  onWait: () => NodeFS.writeSync(1, "waiting\\n"),
  install: () => {
    NodeFS.appendFileSync(dir + "/installs", process.env.NAME + "\\n");
    NodeFS.writeSync(1, "locked\\n");
    if (process.env.HOLD) NodeFS.readFileSync(0);
    NodeFS.writeFileSync(dir + "/done", "");
  },
});
`;

const tempDir = () =>
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-electron-lock-"));

const spawnInstaller = (dir: string, name: string, hold: boolean) =>
  NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
    env: {
      ...process.env,
      SCRIPT: new URL("./ensure-electron-runtime.ts", import.meta.url).href,
      DIR: dir,
      NAME: name,
      ...(hold ? { HOLD: "1" } : {}),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });

const printed = (child: NodeChildProcess.ChildProcess, line: string) =>
  new Promise<void>((resolve) => {
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.split("\n").includes(line)) resolve();
    });
  });

describe("installOnce", () => {
  it("lets a process that waited for the lock skip the install the holder finished", async () => {
    const dir = tempDir();
    const holder = spawnInstaller(dir, "holder", true);
    const holderExit = NodeEvents.once(holder, "exit");
    await printed(holder, "locked");
    const waiter = spawnInstaller(dir, "waiter", false);
    const waiterExit = NodeEvents.once(waiter, "exit");
    await printed(waiter, "waiting");
    holder.stdin?.end();

    assert.deepStrictEqual(await holderExit, [0, null]);
    assert.deepStrictEqual(await waiterExit, [0, null]);
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(dir, "installs"), "utf8"), "holder\n");
    assert.isFalse(NodeFS.existsSync(NodePath.join(dir, "lock")));
  });

  it("takes over a lock whose owner died", () => {
    const lockDir = NodePath.join(tempDir(), "lock");
    NodeFS.mkdirSync(lockDir);
    const deadPid = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
    NodeFS.writeFileSync(NodePath.join(lockDir, "pid"), String(deadPid));
    let installs = 0;

    installOnce({ lockDir, needsInstall: () => true, install: () => installs++ });

    assert.strictEqual(installs, 1);
    assert.isFalse(NodeFS.existsSync(lockDir));
  });

  it("never takes over a lock whose owner is alive, however old it is", () => {
    const lockDir = NodePath.join(tempDir(), "lock");
    NodeFS.mkdirSync(lockDir);
    NodeFS.writeFileSync(NodePath.join(lockDir, "pid"), String(process.pid));
    NodeFS.utimesSync(lockDir, 0, 0);
    let installs = 0;

    assert.throws(
      () =>
        installOnce({ lockDir, needsInstall: () => true, install: () => installs++, timeoutMs: 1 }),
      /Timed out/,
    );
    assert.strictEqual(installs, 0);
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(lockDir, "pid"), "utf8"),
      String(process.pid),
    );
  });

  it("keeps a lock that a live process acquired after its dead owner was observed", () => {
    const lockDir = NodePath.join(tempDir(), "lock");
    NodeFS.mkdirSync(lockDir);
    NodeFS.writeFileSync(NodePath.join(lockDir, "pid"), String(process.pid));
    const deadPid = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;

    assert.isFalse(reclaimDeadLock(lockDir, deadPid));
    assert.deepStrictEqual(NodeFS.readdirSync(lockDir), ["pid"]);
  });

  it("releases the lock when the install fails", () => {
    const lockDir = NodePath.join(tempDir(), "lock");

    assert.throws(() =>
      installOnce({
        lockDir,
        needsInstall: () => true,
        install: () => {
          throw new Error("offline");
        },
      }),
    );
    assert.isFalse(NodeFS.existsSync(lockDir));
  });
});
