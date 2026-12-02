import { assert, describe, it } from "@effect/vitest";

import { reminders } from "./reminders.ts";

describe("reminders", () => {
  it.each<[string, ReadonlyArray<string>, ReadonlyArray<string>, boolean?]>([
    ["nothing changed", [], []],
    ["a test only", ["apps/web/src/a.test.ts"], []],
    ["code without docs", ["apps/web/src/a.ts"], ["docs checked"]],
    ["code with a doc", ["apps/web/src/a.ts", "docs/internals/web-ui.md"], []],
    ["a skill", [".agents/skills/x/SKILL.md"], ["budget", "eval receipt"]],
    ["an eval case", ["evals/skill-routing/cases/x.ts"], ["eval receipt", "docs checked"]],
    ["a role file", [".claude/agents/fixer.md"], ["budget"]],
    ["AGENTS.md", ["AGENTS.md"], ["can an addition be shorter"]],
    ["a contract", ["packages/contracts/src/auth.ts"], ["wire", "docs checked"]],
    [
      "a contract and AGENTS.md (a doc)",
      ["packages/contracts/src/auth.ts", "AGENTS.md"],
      ["wire", "budget"],
    ],
    ["a workflow", [".github/workflows/x.yml"], ["merge_group"]],
    ["a workflow script", [".github/scripts/x.cjs"], ["merge_group", "docs checked"]],
    ["nothing changed, with an open PR", [], ["pr:merge-ready"], true],
    [
      "every kind of change, with an open PR: the docs reminder is dropped",
      [
        ".agents/skills/x/run.ts",
        ".github/workflows/x.yml",
        "packages/contracts/src/auth.ts",
        "apps/web/src/a.ts",
      ],
      ["pr:merge-ready", "merge_group", "wire", "budget", "eval receipt"],
      true,
    ],
  ])("%s", (_name, files, expected, hasOpenPr) => {
    const lines = reminders(files, hasOpenPr);
    assert.strictEqual(lines.length, expected.length);
    expected.forEach((part, index) => assert.include(lines[index], part));
    assert.isAtMost(lines.length, 5);
  });
});
