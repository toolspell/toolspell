import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { buildChunks, cleanMessage, countDir, extract, messageDays, parseTags } from "./funnel.ts";
import { parseRange, resolveFolders } from "./transcripts.ts";

const user = (timestamp: string, content: unknown) =>
  JSON.stringify({ type: "user", timestamp, message: { content } });
const agent = (text: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });

const withDir = (check: (dir: string) => void) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-retro-"));
  try {
    check(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

const session = [
  JSON.stringify({ type: "custom-title", customTitle: "Invented thread" }),
  user("2026-01-05T10:00:00Z", "please add a widget"),
  agent("I added the widget and two extras."),
  user("2026-01-05T10:05:00Z", "I did not ask for extras <system-reminder>noise</system-reminder>"),
  user("2026-01-05T10:06:00Z", "<task-notification>done</task-notification>"),
  user("2026-01-05T10:07:00Z", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
  user("2026-01-05T10:05:30Z", "I did not ask for extras"),
  user("2026-01-09T10:00:00Z", "later message outside the range"),
  JSON.stringify({
    ...JSON.parse(user("2026-01-05T10:09:00Z", "from a subagent")),
    isSidechain: true,
  }),
  "not json",
].join("\n");

const range = parseRange("2026-01-05", "2026-01-05");

describe("extract", () => {
  it("keeps only typed messages in range, once, with the agent's words before them", () => {
    withDir((dir) => {
      const file = NodePath.join(dir, "a.jsonl");
      NodeFS.writeFileSync(file, session);
      const { rows, sessions, chunks } = extract([file], range);
      expect(rows.map((row) => row.text)).toEqual([
        "please add a widget",
        "I did not ask for extras",
      ]);
      expect(rows[1]?.before).toBe("I added the widget and two extras.");
      expect(sessions).toBe(1);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatch(/^### M0001 \| 05\.01\. \d\d:\d\d \| thread: Invented thread\n/);
    });
  });

  it("splits a long conversation into chunks without splitting a message", () => {
    const row = (n: number) => ({
      ts: `2026-01-05T10:${String(n).padStart(2, "0")}:00Z`,
      title: "t",
      text: "x".repeat(2_900),
      before: "",
    });
    const chunks = buildChunks(Array.from({ length: 40 }, (_, n) => row(n)));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 95_000)).toBe(true);
    expect(chunks.join("").match(/^### M/gm)).toHaveLength(40);
  });
});

describe("cleanMessage", () => {
  it("folds a quoted comment into an ON line and shortens images", () => {
    const text =
      '[assistant-quote-1] see this <assistant_citations>[{"text": "the plan", "comment": "too big"}]</assistant_citations> [Image: a.png]';
    expect(cleanMessage(text)).toBe('see this\nON "the plan": too big [image]');
  });
});

describe("countDir", () => {
  it("counts tags per category and day and warns about a chunk without tags", () => {
    withDir((dir) => {
      NodeFS.mkdirSync(NodePath.join(dir, "chunks"));
      NodeFS.mkdirSync(NodePath.join(dir, "tags"));
      const header = (id: string, day: string) =>
        `### ${id} | ${day} 10:00 | thread: t\nAGENT JUST BEFORE: x\nMAINTAINER: y\n\n`;
      NodeFS.writeFileSync(
        NodePath.join(dir, "chunks", "chunk-01.md"),
        header("M0001", "05.01.") + header("M0002", "05.01.") + header("M0003", "06.01."),
      );
      NodeFS.writeFileSync(NodePath.join(dir, "chunks", "chunk-02.md"), header("M0004", "06.01."));
      // A tagger that found nothing to tag saves an empty file: done, not missing.
      NodeFS.writeFileSync(NodePath.join(dir, "chunks", "chunk-03.md"), header("M0005", "07.01."));
      NodeFS.writeFileSync(NodePath.join(dir, "tags", "chunk-03.jsonl"), "");
      NodeFS.writeFileSync(
        NodePath.join(dir, "tags", "chunk-01.jsonl"),
        [
          { id: "M0001", cat: "SCOPE_DOWN" },
          { id: "M0001", cat: "CORRECTION" },
          { id: "M0003", cat: "SCOPE_DOWN" },
          { id: "M0002", cat: "INVENTED" },
          { id: "M9999", cat: "PRAISE" },
        ]
          .map((tag) => JSON.stringify(tag))
          .join("\n") + "\nbroken line\n",
      );
      const report = countDir(dir);
      expect(report).toContain("Messages: 5. Tagged messages: 3 (60 %). Tags: 4.");
      expect(report).toContain("WARNING: 1 tags name unknown message ids and are not counted.");
      expect(report).toContain("WARNING: no tags for chunk-02;");
      expect(report).toContain("WARNING: categories outside the brief: INVENTED");
      expect(report).toContain("| SCOPE_DOWN | 2 | 40 % |");
      expect(report).toContain("| 05.01. | 2 | 3 |");
      expect(report).toContain("| 06.01. | 2 | 1 |");
    });
  });

  it("reads message ids and days back from chunk text", () => {
    expect(messageDays(["### M0007 | 31.12. 23:15 | thread: a b\n"]).get("M0007")).toBe("31.12.");
    expect(parseTags('{"id":"M1","cat":"PRAISE"}\n{"id":2}\n')).toEqual([
      { id: "M1", cat: "PRAISE" },
    ]);
  });
});

describe("resolveFolders", () => {
  it("maps a checkout to its transcript folder and a star to siblings, minus eval folders", () => {
    withDir((root) => {
      for (const name of ["-w-a", "-w-a-b", "-w-a-eval-1", "-w-z"])
        NodeFS.mkdirSync(NodePath.join(root, name));
      const names = (entries: ReadonlyArray<string>) =>
        resolveFolders(entries, root).map((folder) => NodePath.basename(folder));
      expect(names(["/w/a"])).toEqual(["-w-a"]);
      expect(names(["/w/a*"])).toEqual(["-w-a", "-w-a-b"]);
      expect(names(["/w/missing"])).toEqual([]);
    });
  });

  it("resolves a relative checkout path before encoding it", () => {
    withDir((root) => {
      NodeFS.mkdirSync(NodePath.join(root, process.cwd().replaceAll(/[^A-Za-z0-9]/g, "-")));
      expect(resolveFolders(["."], root)).toHaveLength(1);
    });
  });

  it("judges the exclusion on the part after the entry, not on the entry itself", () => {
    withDir((root) => {
      for (const name of ["-probe-a", "-probe-a-b", "-probe-a-probe-1"])
        NodeFS.mkdirSync(NodePath.join(root, name));
      expect(
        resolveFolders(["/probe/a*"], root).map((folder) => NodePath.basename(folder)),
      ).toEqual(["-probe-a", "-probe-a-b"]);
    });
  });
});

describe("parseRange", () => {
  it.each([["2026-02-30"], ["2026-13-01"], ["2026-00-10"], ["2026-1-1"]])("rejects %s", (date) => {
    expect(() => parseRange(date, undefined)).toThrow();
  });

  it("rejects a start after the end and accepts a one-day range", () => {
    expect(() => parseRange("2026-01-06", "2026-01-05")).toThrow("after");
    expect(() => parseRange("2026-01-05", "2026-01-05")).not.toThrow();
  });
});
