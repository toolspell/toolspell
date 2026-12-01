import { assert, describe, it } from "@effect/vitest";

import { reminders } from "./reminders.ts";

describe("reminders", () => {
  it.each<[string, ReadonlyArray<string>, ReadonlyArray<string>]>([
    ["nothing changed", [], []],
    ["a test only", ["apps/web/src/a.test.ts"], []],
    ["code without docs", ["apps/web/src/a.ts"], ["docs checked"]],
    ["code with a doc", ["apps/web/src/a.ts", "docs/internals/web-ui.md"], []],
    ["a skill", [".agents/skills/x/SKILL.md"], ["eval receipt"]],
    ["a role file", [".claude/agents/fixer.md"], ["eval receipt"]],
    ["AGENTS.md", ["AGENTS.md"], ["eval receipt"]],
    ["a contract", ["packages/contracts/src/auth.ts"], ["docs checked", "wire"]],
    [
      "a contract and AGENTS.md (a doc)",
      ["packages/contracts/src/auth.ts", "AGENTS.md"],
      ["eval receipt", "wire"],
    ],
  ])("%s", (_name, files, expected) => {
    const lines = reminders(files);
    assert.strictEqual(lines.length, expected.length);
    expected.forEach((part, index) => assert.include(lines[index], part));
    assert.isAtMost(lines.length, 5);
  });
});
