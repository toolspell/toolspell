import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { compactReminder } from "./compact-reminder.ts";

const withProject = (active: string | undefined, check: (dir: string) => void) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-compact-reminder-"));
  try {
    NodeFS.mkdirSync(NodePath.join(dir, ".plans", "topic"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, ".plans", "topic", "plan.md"), "# Plan\n");
    if (active !== undefined) NodeFS.writeFileSync(NodePath.join(dir, ".plans", "active"), active);
    check(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

describe("compactReminder", () => {
  it.each([
    ["no list file", undefined],
    ["an empty list", "\n"],
    ["only missing paths", ".plans/gone.md\n"],
  ])("stays quiet with %s", (_name, active) => {
    withProject(active, (dir) => expect(compactReminder(dir)).toBeUndefined());
  });

  it("names the listed plan files that exist, relative ones resolved from the project", () => {
    withProject(undefined, (dir) => {
      const plan = NodePath.join(dir, ".plans", "topic", "plan.md");
      NodeFS.writeFileSync(
        NodePath.join(dir, ".plans", "active"),
        `${plan}\n.plans/topic\n.plans/gone.md\n`,
      );
      expect(compactReminder(dir)?.split("\n").slice(1)).toEqual([
        `- ${plan}`,
        `- ${NodePath.join(dir, ".plans", "topic")}`,
      ]);
    });
  });
});
