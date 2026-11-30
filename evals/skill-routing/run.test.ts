import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { readSkills } from "../../scripts/lib/skills.ts";
import { CASES_DIR, loadCases, parseCases } from "./cases.ts";
import { claudeSample, codexSkillRead, verdict, type Sample } from "./grade.ts";
import { comparable, parseVariants } from "./optimize.ts";
import { providerReceipt } from "./receipt.ts";

const sample = (outcome: Sample["outcome"]): Sample => ({ outcome, detail: "" });

describe("verdict", () => {
  it.each([
    ["two of three", ["pass", "pass", "fail"], true],
    ["one of three", ["pass", "fail", "fail"], false],
    ["half", ["pass", "fail"], false],
    ["errored samples left out", ["pass", "error", "error"], true],
    ["nothing graded", ["error", "error"], false],
  ] as const)("judges %s", (_case, outcomes, ok) => {
    expect(verdict(outcomes.map(sample)).ok).toBe(ok);
  });
});

describe("codexSkillRead", () => {
  const command = (text: string) => ({
    type: "item.started",
    item: { id: "item_1", type: "command_execution", command: text, status: "in_progress" },
  });

  it.each([
    [
      "a read of a SKILL.md",
      command("sed -n '1,200p' .agents/skills/gh-stack/SKILL.md"),
      "gh-stack",
    ],
    [
      "an absolute path",
      command("cat /x/repo/.agents/skills/test-toolspell-app/SKILL.md"),
      "test-toolspell-app",
    ],
    [
      "a read in Codex's shell wrapper",
      command("/bin/zsh -lc 'cat .agents/skills/gh-stack/SKILL.md'"),
      "gh-stack",
    ],
    ["a listing of the skills folder", command("ls .agents/skills"), undefined],
    ["a listing of the file", command("ls .agents/skills/gh-stack/SKILL.md"), undefined],
    ["rg --files", command("rg --files .agents/skills | grep SKILL.md"), undefined],
    [
      "a path only in a command's output",
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "find . -name SKILL.md",
          aggregated_output: "./.agents/skills/gh-stack/SKILL.md",
        },
      },
      undefined,
    ],
    [
      "the agent only naming the file",
      {
        type: "item.completed",
        item: { type: "agent_message", text: ".agents/skills/gh-stack/SKILL.md" },
      },
      undefined,
    ],
    ["another event", { type: "turn.completed" }, undefined],
  ])("reads %s", (_case, event, skill) => {
    expect(codexSkillRead(event)).toBe(skill);
  });
});

describe("claudeSample", () => {
  it.each([
    ["every grader passed", { error: null, graders: [{ passed: true }] }, "pass"],
    [
      "the turn cap is still graded",
      { error: "Reached maximum number of turns (3)", graders: [{ passed: false }] },
      "fail",
    ],
    ["an API error is not graded", { error: "exit 1: overloaded", graders: [] }, "error"],
  ] as const)("scores a run where %s", (_case, run, outcome) => {
    expect(claudeSample(run).outcome).toBe(outcome);
  });
});

describe("parseVariants", () => {
  it("keeps shorter strings without em dashes, shortest first", () => {
    const reply =
      'Here you go: ["Medium length one.", "Short.", "Has — a dash.", "x".repeat(99), 3]';
    expect(
      parseVariants(reply.replace('"x".repeat(99)', `"${"x".repeat(99)}"`), "y".repeat(40)),
    ).toEqual(["Short.", "Medium length one."]);
  });

  it("returns nothing for a reply without an array", () => {
    expect(parseVariants("I could not do that.", "anything")).toEqual([]);
  });
});

describe("cases", () => {
  it("covers every skill an agent may load, with a control and a holdout", () => {
    const skills = readSkills()
      .filter((skill) => !skill.manual)
      .map((skill) => skill.id);
    const files = NodeFS.readdirSync(CASES_DIR).map((file) => NodePath.basename(file, ".json"));
    expect(files.toSorted()).toEqual(skills);
    for (const skill of skills) {
      const cases = loadCases(skill);
      expect(
        cases.some((entry) => entry.expect === skill),
        `${skill} needs a positive case`,
      ).toBe(true);
      expect(
        cases.some((entry) => entry.expect === null),
        `${skill} needs a control`,
      ).toBe(true);
      expect(
        cases.some((entry) => entry.holdout),
        `${skill} needs a holdout`,
      ).toBe(true);
    }
  });

  it("rejects a repeated case id", () => {
    const entry = '{"id": "a", "prompt": "p", "expect": null, "source": "s"}';
    expect(() => parseCases("x", `[${entry}, ${entry}]`)).toThrow("repeats");
  });

  it("rejects a case that expects an unknown shape", () => {
    expect(() =>
      parseCases("x", '[{"id": "Bad Id", "prompt": "p", "expect": null, "source": "s"}]'),
    ).toThrow();
  });
});

describe("providerReceipt", () => {
  const entry = { id: "s--a", skill: "s", prompt: "p", expect: "s", source: "x", holdout: false };
  const result = (outcomes: ReadonlyArray<Sample["outcome"]>) =>
    ({
      status: "ran",
      model: "opus",
      harness: "h",
      samples: { "s--a": outcomes.map(sample) },
    }) as const;
  const previous = (cases: Record<string, string>, before?: Record<string, string>) =>
    ({
      status: "ran",
      model: "opus",
      harness: "h",
      date: "d",
      cases,
      ...(before ? { before } : {}),
    }) as const;

  it.each([
    ["a passing run becomes the baseline", previous({ a: "3/3" }), { a: "3/3" }],
    [
      "a failing run keeps the earlier baseline",
      previous({ a: "0/3" }, { a: "3/3" }),
      { a: "3/3" },
    ],
    ["a fixed run becomes the baseline", previous({ a: "3/3" }, { a: "0/3" }), { a: "3/3" }],
    [
      "an ungraded case keeps its earlier score",
      previous({ a: "0/0" }, { a: "3/3" }),
      { a: "3/3" },
    ],
    [
      "a skipped run keeps the earlier baseline",
      { status: "skipped", reason: "limit", baseline: { model: "opus", cases: { a: "3/3" } } },
      { a: "3/3" },
    ],
  ] as const)("%s", (_case, prior, before) => {
    expect(
      providerReceipt(result(["fail", "fail", "fail"]), [entry], prior, true, "d"),
    ).toMatchObject({
      before,
    });
  });
});

describe("comparable", () => {
  const ran = { status: "ran", model: "m", harness: "h", samples: {} } as const;
  const skipped = { status: "skipped", reason: "no login" } as const;

  it.each([
    ["both sides ran", { claude: ran }, { claude: ran }, true],
    ["the candidate was skipped", { claude: ran }, { claude: skipped }, false],
    ["every provider was skipped", { claude: skipped }, { claude: skipped }, false],
  ] as const)("judges %s", (_case, before, after, expected) => {
    expect(comparable(before, after)).toBe(expected);
  });
});
