// Every file a run writes lives in one directory in the checkout's gitignored .toolspell, named for
// the branch and process, and is removed when the run ends. Codex warns and skips its helper
// aliases when CODEX_HOME is under the OS temp directory, so runs stay out of it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { setDescription } from "../../scripts/lib/skills.ts";

export const ROOT = NodePath.resolve(import.meta.dirname, "../..");
const RUNS = NodePath.join(ROOT, ".toolspell", "eval-runs");

const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

const branchLabel = () => {
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const label = branch === "HEAD" ? git("rev-parse", "--short", "HEAD") : branch;
  return label.replace(/[^\w.-]+/g, "-");
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Removes run directories whose process is gone, such as one killed before its cleanup ran. */
const sweep = () => {
  if (!NodeFS.existsSync(RUNS)) return;
  for (const name of NodeFS.readdirSync(RUNS)) {
    const pid = Number(/-(\d+)$/.exec(name)?.[1]);
    if (!Number.isInteger(pid) || !alive(pid)) remove(NodePath.join(RUNS, name));
  }
};

const remove = (dir: string) => {
  // Claude Code's kept eval directories can be read-only; make them writable before removing.
  NodeChildProcess.spawnSync("chmod", ["-R", "u+rwx", dir]);
  NodeFS.rmSync(dir, { recursive: true, force: true });
};

export const createRunDir = () => {
  sweep();
  const dir = NodePath.join(RUNS, `${branchLabel()}-${process.pid}`);
  NodeFS.mkdirSync(dir, { recursive: true });
  const cleanup = () => remove(dir);
  process.once("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      cleanup();
      process.exit(130);
    });
  }
  return dir;
};

/** Skill descriptions under test, by skill id; skills not named keep their committed text. */
export type Variants = Readonly<Record<string, string>>;

/** Copies the skills into `dir`, with any variant description written into the copy. */
export const copySkills = (dir: string, variants: Variants) => {
  NodeFS.cpSync(NodePath.join(ROOT, ".agents", "skills"), dir, { recursive: true });
  for (const [id, description] of Object.entries(variants)) {
    const file = NodePath.join(dir, id, "SKILL.md");
    NodeFS.writeFileSync(file, setDescription(NodeFS.readFileSync(file, "utf8"), description));
  }
};

/** A git repository holding only what decides routing: AGENTS.md and the skills. */
export const createRepoCopy = (runDir: string, variants: Variants) => {
  const repo = NodePath.join(runDir, "repo");
  NodeFS.mkdirSync(repo, { recursive: true });
  NodeFS.copyFileSync(NodePath.join(ROOT, "AGENTS.md"), NodePath.join(repo, "AGENTS.md"));
  copySkills(NodePath.join(repo, ".agents", "skills"), variants);
  NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: repo });
  return repo;
};

/** AGENTS.override.md replaces instructions for its directory, so routing would not be ours. */
export const repoOverrides = () =>
  git("ls-files", "--cached", "--others", "--exclude-standard", "*AGENTS.override.md")
    .split("\n")
    .filter(Boolean);
