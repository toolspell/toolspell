import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { collectFiles, findHits, formatBlock } from "./weakening-phrases.ts";

describe("findHits", () => {
  it.each([
    "Keeping behavior identical to today.",
    "keep today's behaviour for this file",
    "keep today’s behavior for this file",
    "Works as before.",
    "There is no consumer of this yet.",
    "No callers use it.",
    "Retries are not adopted.",
  ])("flags %j", (line) => {
    expect(findHits("a.md", line)).toHaveLength(1);
  });

  it.each(["The cache stays warm.", "Timeouts are left out on purpose.", "Nothing before this."])(
    "ignores %j",
    (line) => {
      expect(findHits("a.md", line)).toEqual([]);
    },
  );

  it.each([
    [
      "a phrase on one line",
      "ok\nBehaves as before.\n",
      { file: "a.md", line: 2, phrase: "as before", text: "Behaves as before." },
    ],
    [
      "a phrase wrapped over a line break, at its first line",
      "ok\nKeeping behavior\nidentical to today.",
      { file: "a.md", line: 2, phrase: "Keeping behavior identical", text: "Keeping behavior" },
    ],
  ])("reports the file, the 1-based line and the phrase of %s", (_name, content, expected) => {
    expect(findHits("a.md", content)).toEqual([expected]);
  });
});

describe("collectFiles", () => {
  it("walks folders for text files and skips node_modules", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-weakenings-"));
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "sub"));
      NodeFS.mkdirSync(NodePath.join(dir, "node_modules"));
      NodeFS.writeFileSync(NodePath.join(dir, "plan.md"), "");
      NodeFS.writeFileSync(NodePath.join(dir, "sub", "report.txt"), "");
      NodeFS.writeFileSync(NodePath.join(dir, "sub", "code.ts"), "");
      NodeFS.writeFileSync(NodePath.join(dir, "node_modules", "x.md"), "");
      expect(collectFiles(dir)).toEqual([
        NodePath.join(dir, "plan.md"),
        NodePath.join(dir, "sub", "report.txt"),
      ]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("formatBlock", () => {
  it("prints one block with a file:line per hit", () => {
    const hits = [
      { file: "brief.md", line: 1, phrase: "as before", text: "as before" },
      { file: "plan.md", line: 7, phrase: "no consumer", text: "no consumer" },
    ];
    expect(formatBlock(hits).split("\n")).toEqual([
      expect.stringMatching(/^Possible weakenings: 2 hits\./),
      'brief.md:1: "as before": as before',
      'plan.md:7: "no consumer": no consumer',
    ]);
  });
});
