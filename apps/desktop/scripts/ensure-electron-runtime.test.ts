// @effect-diagnostics nodeBuiltinImport:off - tests a plain Node script across real processes and lock directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { installOnce, ownerRecord, reclaimStaleLock } from "./ensure-electron-runtime.ts";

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

  const deadPid = () => NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;

  // Builds a lock as a crashed or live owner left it; `old` paths get an mtime long past.
  const makeLock = (
    owner: string | undefined,
    old: ReadonlyArray<string> = [],
    dirs: ReadonlyArray<string> = [],
  ) => {
    const lockDir = NodePath.join(tempDir(), "lock");
    NodeFS.mkdirSync(lockDir);
    for (const dir of dirs) NodeFS.mkdirSync(NodePath.join(lockDir, dir));
    if (owner !== undefined) NodeFS.writeFileSync(NodePath.join(lockDir, "owner"), owner);
    for (const path of old) NodeFS.utimesSync(NodePath.join(lockDir, path), 0, 0);
    return lockDir;
  };

  it.each([
    ["whose owner died", () => makeLock(`${deadPid()} 0`)],
    [
      "older than the timeout whose pid now belongs to another process",
      () => makeLock(`${process.pid} 0`, ["owner"]),
    ],
    ["whose owner died before writing its record", () => makeLock(undefined, ["."])],
    ["whose owner record stayed empty", () => makeLock("", ["owner"])],
    [
      "whose reclaimer died holding its turn",
      () => makeLock(`${deadPid()} 0`, ["reclaim.1"], ["reclaim.1"]),
    ],
  ])("takes over a lock %s", (_name, lock) => {
    const lockDir = lock();
    let installs = 0;

    installOnce({ lockDir, needsInstall: () => true, install: () => installs++, timeoutMs: 1 });

    assert.strictEqual(installs, 1);
    assert.isFalse(NodeFS.existsSync(lockDir));
  });

  it.each([
    ["whose owner is alive, however old it is", () => makeLock(ownerRecord(), ["owner"])],
    ["whose owner is still writing its record", () => makeLock("")],
    ["while a live reclaimer holds its turn", () => makeLock(`${deadPid()} 0`, [], ["reclaim.1"])],
  ])("never takes over a lock %s", (_name, lock) => {
    const lockDir = lock();
    const before = NodeFS.readdirSync(lockDir).toSorted();
    let installs = 0;

    assert.throws(
      () =>
        installOnce({ lockDir, needsInstall: () => true, install: () => installs++, timeoutMs: 1 }),
      /Timed out/,
    );
    assert.strictEqual(installs, 0);
    assert.deepStrictEqual(NodeFS.readdirSync(lockDir).toSorted(), before);
  });

  it.each([
    // The stale owner died; a live one recreated the lock since.
    ["a live owner's record", () => ownerRecord(), () => `${deadPid()} 0`, 0],
    // The stale lock had no record either; only its identity tells the new one apart.
    ["a new lock with no record yet", () => "", () => "", 1],
  ])(
    "keeps a lock that a live process acquired after its stale owner was observed: %s",
    (_name, record, staleRecord, inoOffset) => {
      const lockDir = makeLock(record());
      const stale = {
        ino: NodeFS.statSync(lockDir).ino + inoOffset,
        record: staleRecord(),
        ageMs: 0,
      };

      assert.isFalse(reclaimStaleLock(lockDir, stale));
      assert.deepStrictEqual(NodeFS.readdirSync(lockDir), ["owner"]);
    },
  );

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
