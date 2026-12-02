// Runs the fast checks for this branch's changes, uncommitted and untracked files included.
// `vp run check:changed [ref]` compares against the merge base with <ref>, by default origin/main
// or main; on main itself, pass a ref such as HEAD~1. `--title-only` (PR title and body rules) is the pre-push hook's check.
// Adapted from T3 Code's scripts/check-changed.ts (MIT).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { affectedPackages, readWorkspace, type WorkspacePackage } from "./lib/affected.ts";
import {
  bodyProblems,
  failedRules,
  budgetNote,
  multiCommitNote,
  openPr,
  prMergeBase,
  titleProblems,
} from "./lib/pr-rules.ts";
import { reminders } from "./lib/reminders.ts";
import { vpCommand } from "./lib/vp.ts";

const root = NodePath.dirname(import.meta.dirname);
const CODE = /\.(?:[cm]?[jt]sx?)$/;
const AGENT_DOCS_TEST = "scripts/agent-docs.test.ts";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" });

const refExists = (cwd: string, ref: string) => {
  try {
    git(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
};

export const changedFiles = (baseRef: string | undefined, cwd = root) => {
  const base = baseRef ?? (refExists(cwd, "origin/main") ? "origin/main" : "main");
  const mergeBase = git(cwd, ["merge-base", "HEAD", base]).trim();
  const onBase =
    baseRef === undefined && mergeBase === git(cwd, ["rev-parse", "HEAD"]).trim()
      ? git(cwd, ["branch", "--show-current"]).trim()
      : "";
  // -z lists paths raw; otherwise git quotes and escapes non-ASCII ones, which then match no file.
  // Committed dependency sources are never checked; their bump changes a checked manifest.
  const paths = ["--", ".", ":(exclude).repos"];
  const tracked = git(cwd, ["diff", "--name-only", "--no-renames", "-z", mergeBase, ...paths]);
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", ...paths]);
  return {
    mergeBase,
    files: [...new Set([...tracked.split("\0"), ...untracked.split("\0")])].filter(Boolean).sort(),
    notice:
      onBase === "main"
        ? "on main: checking uncommitted changes only; pass a ref such as HEAD~1 to check commits"
        : undefined,
  };
};

/**
 * Path filters for one `vp test run` from the root: every test of the affected packages, and the
 * agent-docs check. No filter runs every test. Until GitHub CI runs the full suites this is the only
 * gate, so it runs whole packages; T3 Code runs tests beside changes plus a map of cross-file guards.
 */
export const testFilters = (
  workspace: ReadonlyArray<WorkspacePackage>,
  affected: ReadonlyArray<string> | undefined,
) => {
  if (affected === undefined) return [];
  const dirs = workspace
    .filter((pkg) => affected.includes(pkg.name) && pkg.scripts.has("test"))
    .map((pkg) => `${pkg.dir}/`);
  return dirs.includes("scripts/") ? dirs : [...dirs, AGENT_DOCS_TEST];
};

interface Step {
  readonly name: string;
  readonly command: ReadonlyArray<string>;
}

interface Result {
  readonly name: string;
  readonly ok: boolean;
  readonly seconds: number;
  readonly output: string;
}

const run = (step: Step) =>
  new Promise<Result>((resolve) => {
    const started = performance.now();
    const [name, ...args] = step.command;
    const [command, commandArgs] = name === "vp" ? vpCommand(args) : [name!, args];
    const child = NodeChildProcess.spawn(command, commandArgs, {
      cwd: root,
      env: { ...process.env, FORCE_COLOR: "1" },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk));
    child.on("error", (error) => (output += `${error.message}\n`));
    child.on("close", (code) =>
      resolve({
        name: step.name,
        ok: code === 0,
        seconds: (performance.now() - started) / 1000,
        output,
      }),
    );
  });

/**
 * Fails on a title or body the PR has or would get that `PR title` rejects. Branches only.
 * Also says whether the branch has an open PR.
 */
const checkTitles = (mergeBase: string, onBase: boolean) => {
  if (onBase || git(root, ["branch", "--show-current"]).trim() === "") {
    return { failed: [], hasOpenPr: false, labels: undefined, base: undefined };
  }
  const pr = openPr(root);
  const prTitle = pr?.title;
  const problems = [...titleProblems(root, mergeBase, prTitle), ...bodyProblems(pr?.body)];
  for (const problem of problems) process.stdout.write(`check:changed: ${problem}\n`);
  const note = prTitle === undefined ? multiCommitNote(root, mergeBase) : undefined;
  if (note !== undefined) process.stdout.write(`check:changed: ${note}\n`);
  return {
    failed: failedRules(problems),
    hasOpenPr: pr !== undefined,
    labels: pr?.labels,
    base: pr?.baseRefName,
  };
};

const main = async () => {
  const args = process.argv.slice(2);
  const { mergeBase, files, notice } = changedFiles(args.find((arg) => !arg.startsWith("--")));
  if (args.includes("--title-only")) {
    if (checkTitles(mergeBase, notice !== undefined).failed.length > 0) process.exitCode = 1;
    return;
  }
  if (notice !== undefined) process.stdout.write(`check:changed: ${notice}.\n`);
  const titles = checkTitles(mergeBase, notice !== undefined);
  const { hasOpenPr } = titles;
  const failedPrRules = [...titles.failed];
  const note = budgetNote(root, prMergeBase(root, titles.base, mergeBase), files, titles.labels);
  if (note !== undefined) process.stdout.write(`check:changed: ${note.text}\n`);
  if (note?.failed) failedPrRules.push("Agent context budget");
  // Commits only: uncommitted changes are scanned by the commit hook, and gitleaks scans one
  // directory or a git range, not a file list. Commits that add and remove a secret net no files.
  const secrets: Step = {
    name: "secrets",
    command: [process.execPath, "scripts/check-secrets.ts", "--since", mergeBase],
  };
  if (files.length === 0) {
    const result = await run(secrets);
    if (!result.ok) {
      process.stdout.write(`--- secrets ---\n${result.output}\n`);
      process.exitCode = 1;
      return;
    }
    if (failedPrRules.length > 0) process.exitCode = 1;
    process.stdout.write("check:changed: no changes.\n");
    return;
  }
  const exists = (file: string) => NodeFS.existsSync(NodePath.join(root, file));
  const present = files.filter(exists);
  const code = present.filter((file) => CODE.test(file));
  const workspace = readWorkspace(root);
  const affected = affectedPackages(workspace, files);
  const typecheckFilters = (affected ?? workspace.map((pkg) => pkg.name)).flatMap((name) =>
    workspace.find((pkg) => pkg.name === name)?.scripts.has("typecheck") ? ["--filter", name] : [],
  );

  const parallel: Array<Step> = [
    ...(present.length > 0
      ? [
          {
            name: "format",
            command: ["vp", "fmt", "--check", "--no-error-on-unmatched-pattern", ...present],
          },
        ]
      : []),
    ...(code.length > 0
      ? [{ name: "lint", command: ["vp", "lint", "--no-error-on-unmatched-pattern", ...code] }]
      : []),
    ...(present.length > 0
      ? [{ name: "naming", command: [process.execPath, "scripts/check-naming.ts", ...present] }]
      : []),
    secrets,
    ...(files.some((file) => file.endsWith("package.json") || file === "pnpm-workspace.yaml")
      ? [{ name: "pinned", command: [process.execPath, "scripts/check-pinned.ts"] }]
      : []),
    ...(code.length > 0 || files.some((file) => file.endsWith("package.json"))
      ? [{ name: "knip", command: ["vp", "run", "knip"] }]
      : []),
    ...(files.some((file) => file.startsWith(".github/"))
      ? [
          {
            name: "actionlint",
            command: [process.execPath, "scripts/lib/tools.ts", "actionlint"],
          },
        ]
      : []),
    ...(typecheckFilters.length > 0
      ? [
          {
            name: `typecheck (${typecheckFilters.length / 2} packages)`,
            command: ["vp", "run", "--cache", "--parallel", ...typecheckFilters, "typecheck"],
          },
        ]
      : []),
    // The root project (vite.config.ts, .coderabbit.config.ts) belongs to no package, so a change
    // to it is always a full run.
    ...(affected === undefined
      ? [{ name: "typecheck (root)", command: ["vp", "run", "typecheck:root"] }]
      : []),
  ];
  // From the repo root, the root vite.config.ts hands each file to its package's config.
  const tests = testFilters(workspace, affected);
  const serial: Array<Step> = [
    {
      name: `test (${tests.length === 0 ? "all" : tests.join(" ")})`,
      command: ["vp", "test", "run", "--passWithNoTests", ...tests],
    },
  ];

  process.stdout.write(
    `check:changed: ${files.length} changed files, ${affected === undefined ? "all" : affected.length} affected packages\n`,
  );
  const report = (result: Result) => {
    if (!result.ok) process.stdout.write(`\n--- ${result.name} ---\n${result.output}\n`);
    return result;
  };
  const results = await Promise.all(parallel.map((step) => run(step).then(report)));
  for (const step of serial) results.push(report(await run(step)));

  process.stdout.write("\n");
  for (const result of results) {
    process.stdout.write(
      `${result.ok ? "pass" : "FAIL"}  ${result.seconds.toFixed(1).padStart(5)}s  ${result.name}\n`,
    );
  }
  for (const rule of failedPrRules) process.stdout.write(`FAIL         ${rule}\n`);
  if (failedPrRules.length > 0 || results.some((result) => !result.ok)) process.exitCode = 1;
  const lines = reminders(files, hasOpenPr);
  if (lines.length > 0)
    process.stdout.write(`\n${lines.map((line) => `remember: ${line}`).join("\n")}\n`);
};

if (import.meta.main) await main();
