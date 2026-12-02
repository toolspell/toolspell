import { describe, expect, it } from "vite-plus/test";

import { parseRange, type TranscriptLine } from "./transcripts.ts";
import { family, minutes, readUsage, toolKind, usageReport } from "./usage.ts";

const call = (
  id: string,
  model: string,
  output: number,
  cacheRead: number,
  ts: string,
  tool?: string,
): TranscriptLine => ({
  type: "assistant",
  timestamp: ts,
  message: {
    id,
    model,
    usage: {
      input_tokens: 10,
      output_tokens: output,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: 5,
    },
    content:
      tool === undefined
        ? []
        : [{ type: "tool_use", id: `use-${id}`, name: "Bash", input: { command: tool } }],
  },
});
const result = (id: string, ts: string): TranscriptLine => ({
  type: "user",
  timestamp: ts,
  message: { content: [{ type: "tool_result", tool_use_id: `use-${id}` }] },
});

const sonnet = [
  call("a", "claude-sonnet-x", 1, 100, "2026-01-05T10:00:00Z"),
  call("b", "claude-sonnet-x", 5, 200, "2026-01-05T10:10:00Z", "vp run check:changed"),
  call("b", "claude-sonnet-x", 9, 300, "2026-01-05T10:10:00Z", "vp run check:changed"),
  result("b", "2026-01-05T10:10:30Z"),
];
const opus = [
  call("c", "claude-opus-x", 2, 1_000_000, "2026-01-05T11:00:00Z"),
  call("d", "claude-opus-x", 2, 3_000_000, "2026-01-05T11:30:00Z"),
];

describe("usage", () => {
  it("counts a streamed message once, by its fullest line, and times its tool", () => {
    const usage = readUsage(sonnet);
    expect(usage.calls).toBe(2);
    expect(usage.output).toBe(10);
    expect(usage.cacheRead).toBe(400);
    expect(usage.toolSeconds.get("Bash:check:changed")).toEqual({ seconds: 30, n: 1 });
    expect(minutes(usage)).toBeCloseTo(10.5);
  });

  it("names models and tools", () => {
    expect(family("claude-haiku-5-5")).toBe("haiku");
    expect(family(undefined)).toBe("other");
    expect(toolKind("mcp__x__dish_Bash", { command: "git log" })).toBe("Bash:git/gh");
    expect(toolKind("mcp__x__dish_Read", undefined)).toBe("Read");
  });

  it("reports the share of agent time not on Opus within the date range", () => {
    const report = usageReport(
      [opus],
      [
        sonnet,
        opus,
        opus.map((line) => Object.assign({}, line, { timestamp: "2025-01-01T00:00:00Z" })),
      ],
      parseRange("2026-01-05", "2026-01-05"),
    );
    expect(report).toContain("Subagents: 2, 41 agent-minutes");
    expect(report).toContain("Agent time not on Opus: 26 % (11 of 41 minutes).");
    expect(report).toContain("| sonnet | 1 |");
    expect(report).toContain("| Bash:check:changed | 1 | 1 |");
  });

  it("counts only the lines inside the range of a session that spans its boundary", () => {
    const spanning = [
      call("e", "claude-opus-x", 1, 100, "2026-01-04T12:00:00Z"),
      call("f", "claude-opus-x", 1, 200, "2026-01-05T12:00:00Z"),
      call("g", "claude-opus-x", 1, 400, "2026-01-06T12:00:00Z"),
    ];
    const report = usageReport([spanning], [], parseRange("2026-01-05", "2026-01-05"));
    expect(report).toContain("Main sessions: 1, 1 calls,");
    expect(report).toContain("cache read 0,0 M");
  });
});
