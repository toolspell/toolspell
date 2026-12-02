// The PR rules a push can break without any code: the title the squash commit takes, the Surfaces
// section of the body, and the label that agent context growth needs. CI enforces them; this finds
// them before the push.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { bodyProblem, titleProblem } from "../../.github/scripts/pr-title.cjs";

const BUDGET = "scripts/agent-context-budget.json";
export const BUDGET_LABEL = "pr:agent-context-increase";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" });

/** The open PR's title, body and label names for the current branch, or undefined without a PR, `gh`, or a network. */
export const openPr = (cwd: string) => {
  try {
    const json = NodeChildProcess.execFileSync(
      "gh",
      [
        "pr",
        "view",
        "--json",
        "title,body,state,labels,baseRefName",
        "--jq",
        'select(.state == "OPEN")',
      ],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    ).trim();
    if (json === "") return undefined;
    const { title, body, labels, baseRefName } = JSON.parse(json) as {
      title: string;
      body: string;
      baseRefName: string;
      labels: ReadonlyArray<{ name: string }>;
    };
    return { title, body, baseRefName, labels: labels.map((label) => label.name) };
  } catch {
    return undefined;
  }
};

/**
 * What the PR is judged against: the merge base with its own base branch, as CI's `HEAD^1` is, so a
 * stack layer does not answer for the layers below it. Falls back to `mergeBase` (against main).
 */
export const prMergeBase = (cwd: string, baseRefName: string | undefined, mergeBase: string) => {
  if (baseRefName === undefined) return mergeBase;
  for (const ref of [`origin/${baseRefName}`, baseRefName]) {
    try {
      return git(cwd, ["merge-base", "HEAD", ref]).trim();
    } catch {}
  }
  return mergeBase;
};

/** Problems with the open PR's body, as the `PR title` check judges it. */
export const bodyProblems = (body: string | undefined) => {
  const problem = body === undefined ? undefined : bodyProblem(body);
  return problem === undefined ? [] : [`PR body: ${problem}`];
};

/** The rules that failed, named by the prefix of their problems ("PR title", "PR body", ...). */
export const failedRules = (problems: ReadonlyArray<string>) => [
  ...new Set(problems.map((problem) => problem.slice(0, problem.indexOf(":")))),
];

/**
 * Problems with the titles this branch's PR can get. An open PR's title is the squash subject.
 * Before one exists, `gh pr create --fill` and `gh stack submit --auto` take the subject of a
 * single commit, so every commit subject on the branch must already be a valid title. With several
 * commits they take the branch name instead, which `multiCommitNote` warns about.
 */
export const titleProblems = (cwd: string, mergeBase: string, prTitle: string | undefined) => {
  if (prTitle !== undefined) {
    const problem = titleProblem(prTitle);
    return problem === undefined ? [] : [`PR title: ${problem}`];
  }
  const subjects = git(cwd, ["log", "--no-merges", "--format=%s", `${mergeBase}..HEAD`])
    .split("\n")
    .filter(Boolean);
  return subjects.flatMap((subject) => {
    const problem = titleProblem(subject);
    return problem === undefined ? [] : [`commit subject: ${problem}`];
  });
};

const readBudget = (text: string | undefined): Record<string, number> =>
  text === undefined ? {} : JSON.parse(text);

/** Budget keys that grew or are new compared to the merge base, as agent-context-budget.yml does. */
export const budgetGrowth = (base: string | undefined, head: string | undefined) => {
  const before = readBudget(base);
  return Object.entries(readBudget(head)).flatMap(([key, value]) => {
    const old = before[key];
    if (old === undefined) return base === undefined ? [] : [`${key}: new (+${value})`];
    return value > old ? [`${key}: ${old} -> ${value} (+${value - old})`] : [];
  });
};

/**
 * What the budget file's growth means for the PR: the label is only useful before the first run of
 * `Agent context budget`, so with no PR yet the note says to open it with the label, and an open PR
 * without it fails. `prLabels` is undefined while no PR is open.
 */
export const budgetNote = (
  cwd: string,
  mergeBase: string,
  files: ReadonlyArray<string>,
  prLabels?: ReadonlyArray<string>,
): { text: string; failed: boolean } | undefined => {
  if (!files.includes(BUDGET)) return undefined;
  const show = (ref: string) => {
    try {
      return git(cwd, ["show", `${ref}:${BUDGET}`]);
    } catch {
      return undefined;
    }
  };
  const file = NodePath.join(cwd, BUDGET);
  const head = NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
  let grown: Array<string>;
  try {
    grown = budgetGrowth(show(mergeBase), head);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { text: `${BUDGET} is not valid JSON: ${error.message}`, failed: false };
    }
    throw error;
  }
  if (grown.length === 0) return undefined;
  const grew = `agent context grew (${grown.join(", ")})`;
  if (prLabels === undefined) {
    return {
      text: `${grew}: open the PR with the label, gh pr create --label ${BUDGET_LABEL}; added after the first run, it leaves a red Agent context budget run.`,
      failed: false,
    };
  }
  return prLabels.includes(BUDGET_LABEL)
    ? undefined
    : { text: `${grew}: the open PR needs the label ${BUDGET_LABEL}.`, failed: true };
};

/** Before a PR exists, several commits mean `--fill` and `--auto` would title it by branch name. */
export const multiCommitNote = (cwd: string, mergeBase: string) => {
  const count = Number(git(cwd, ["rev-list", "--count", "--no-merges", `${mergeBase}..HEAD`]));
  return count > 1
    ? `${count} commits and no open PR: give the PR its title explicitly, since gh pr create --fill and gh stack submit --auto would use the branch name.`
    : undefined;
};
