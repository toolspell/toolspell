import { assert, describe, it } from "@effect/vitest";

import { reminders } from "./reminders.ts";

describe("reminders", () => {
  it.each<[string, ReadonlyArray<string>, ReadonlyArray<string>]>([
    ["nothing changed", [], []],
    ["a test only", ["apps/web/src/a.test.ts"], []],
    ["code without docs", ["apps/web/src/a.ts"], ["docs checked"]],
    ["code with a doc", ["apps/web/src/a.ts", "docs/internals/web-ui.md"], []],
    ["a skill", [".agents/skills/x/SKILL.md"], ["budget", "eval receipt"]],
    ["an eval case", ["evals/skill-routing/cases/x.ts"], ["docs checked", "eval receipt"]],
    ["a role file", [".claude/agents/fixer.md"], ["budget"]],
    ["AGENTS.md", ["AGENTS.md"], ["budget"]],
    ["a contract", ["packages/contracts/src/auth.ts"], ["docs checked", "wire"]],
    [
      "a contract and AGENTS.md (a doc)",
      ["packages/contracts/src/auth.ts", "AGENTS.md"],
      ["budget", "wire"],
    ],
  ])("%s", (_name, files, expected) => {
    const lines = reminders(files);
    assert.strictEqual(lines.length, expected.length);
    expected.forEach((part, index) => assert.include(lines[index], part));
    assert.isAtMost(lines.length, 5);
  });
});
