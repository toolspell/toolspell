import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  BUDGET_LABEL,
  bodyProblems,
  budgetGrowth,
  budgetNote,
  failedRules,
  multiCommitNote,
  prMergeBase,
  titleProblems,
} from "./pr-rules.ts";

const repo = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-pr-rules-"));
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const commit = (subject: string, file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, file), content);
    git("add", ".");
    git("commit", "--quiet", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit, [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true }) };
};

describe("titleProblems", () => {
  it("checks every commit subject before a PR exists, and only the PR title after", () => {
    using fixture = repo();
    fixture.commit("chore: base", "a.ts", "");
    fixture.git("switch", "--quiet", "--create", "side");
    fixture.commit("fix(web): good subject", "b.ts", "");
    fixture.commit("WIP", "c.ts", "");
    fixture.git("switch", "--quiet", "main");
    fixture.commit("chore: on main", "d.ts", "");
    fixture.git("switch", "--quiet", "side");
    fixture.git("merge", "--quiet", "--no-edit", "main");
    const mergeBase = fixture.git("merge-base", "HEAD", "main");

    const problems = titleProblems(fixture.dir, mergeBase, undefined);
    assert.strictEqual(problems.length, 1);
    assert.include(problems[0], '"WIP"');
    assert.include(multiCommitNote(fixture.dir, mergeBase), "2 commits");
    assert.deepStrictEqual(titleProblems(fixture.dir, mergeBase, "feat(web): job list"), []);
    assert.include(titleProblems(fixture.dir, mergeBase, "Side")[0], "PR title");
  });
});

describe("budgetGrowth", () => {
  it.each<[string, string | undefined, string | undefined, ReadonlyArray<string>]>([
    ["no change", '{"a":1}', '{"a":1}', []],
    ["a cut", '{"a":2}', '{"a":1}', []],
    ["a grown value", '{"a":1}', '{"a":3}', ["a: 1 -> 3 (+2)"]],
    ["a new key", '{"a":1}', '{"a":1,"b":4}', ["b: new (+4)"]],
    ["a base without a budget", undefined, '{"a":1}', []],
  ])("%s", (_name, base, head, grown) => {
    assert.deepStrictEqual(budgetGrowth(base, head), grown);
  });
});

describe("budgetNote", () => {
  it("names the label when the change grows the budget file", () => {
    using fixture = repo();
    const budget = "scripts/agent-context-budget.json";
    const base = fixture.commit("chore: base", budget, '{"agentsMdBytes":10}');
    NodeFS.writeFileSync(NodePath.join(fixture.dir, budget), '{"agentsMdBytes":12}');

    const before = budgetNote(fixture.dir, base, [budget]);
    assert.include(before?.text, `gh pr create --label ${BUDGET_LABEL}`);
    assert.isFalse(before?.failed);
    const unlabeled = budgetNote(fixture.dir, base, [budget], ["pr:fast-lane"]);
    assert.include(unlabeled?.text, `needs the label ${BUDGET_LABEL}`);
    assert.isTrue(unlabeled?.failed);
    assert.isUndefined(budgetNote(fixture.dir, base, [budget], [BUDGET_LABEL]));
    assert.isUndefined(budgetNote(fixture.dir, base, ["other.ts"]));
    NodeFS.writeFileSync(NodePath.join(fixture.dir, budget), '{"agentsMdBytes":');
    assert.include(budgetNote(fixture.dir, base, [budget])?.text, "is not valid JSON");
  });
});

describe("prMergeBase", () => {
  it("uses the PR's own base branch, so a stack layer ignores the growth below it", () => {
    using fixture = repo();
    const budget = "scripts/agent-context-budget.json";
    const main = fixture.commit("chore: base", budget, '{"agentsMdBytes":10}');
    fixture.git("switch", "--quiet", "--create", "lower");
    const lower = fixture.commit("chore: lower", budget, '{"agentsMdBytes":12}');
    fixture.git("switch", "--quiet", "--create", "upper");
    fixture.commit("chore: upper", "x.ts", "");

    assert.strictEqual(prMergeBase(fixture.dir, "lower", main), lower);
    assert.strictEqual(prMergeBase(fixture.dir, "main", main), main);
    assert.strictEqual(prMergeBase(fixture.dir, undefined, main), main);
    assert.strictEqual(prMergeBase(fixture.dir, "gone", main), main);
    assert.isUndefined(budgetNote(fixture.dir, lower, [budget], []));
    assert.isTrue(budgetNote(fixture.dir, main, [budget], [])?.failed);
  });
});

describe("bodyProblems", () => {
  it("skips a branch without a PR and flags a body without Surfaces", () => {
    assert.deepStrictEqual(bodyProblems(undefined), []);
    assert.include(bodyProblems("## Problem\nx")[0], "PR body");
  });
});

describe("failedRules", () => {
  it("names each failed rule once", () => {
    assert.deepStrictEqual(failedRules([]), []);
    assert.deepStrictEqual(
      failedRules(["PR body: no Surfaces", "PR title: bad", "PR body: other"]),
      ["PR body", "PR title"],
    );
  });
});
