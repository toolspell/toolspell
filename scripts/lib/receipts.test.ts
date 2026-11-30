import { describe, expect, it } from "vite-plus/test";

import { checkReceipts, inputHash, regressed, type SkillReceipt } from "./receipts.ts";
import type { Skill } from "./skills.ts";

const skill: Skill = {
  id: "no-cases-skill",
  file: ".agents/skills/no-cases-skill/SKILL.md",
  listed: { name: "no-cases-skill", description: "Does things." },
  upstream: undefined,
  manual: false,
};
const ran = (cases: Record<string, string>, before?: Record<string, string>) =>
  ({
    status: "ran",
    model: "opus",
    harness: "claude 1",
    date: "2026-11-29",
    cases,
    ...(before ? { before } : {}),
  }) as const;
const receipt = (providers: SkillReceipt["providers"], extra: Partial<SkillReceipt> = {}) => ({
  [skill.id]: { inputHash: inputHash(skill), providers, ...extra },
});

describe("regressed", () => {
  it("lists cases that passed before and fail now", () => {
    expect(regressed({ a: "3/3", b: "1/3", c: "2/3" }, { a: "1/3", b: "0/3", c: "2/2" })).toEqual([
      "a",
    ]);
  });
});

describe("checkReceipts", () => {
  it.each([
    ["a missing receipt", {}, ["no eval receipt"], []],
    [
      "a changed description",
      { [skill.id]: { inputHash: "sha256:old", providers: { claude: ran({ a: "3/3" }) } } },
      ["changed since its last eval"],
      [],
    ],
    ["a current receipt", receipt({ claude: ran({ a: "3/3" }) }), [], []],
    [
      "one provider skipped",
      receipt({ claude: ran({ a: "3/3" }), codex: { status: "skipped", reason: "no login" } }),
      [],
      ["codex was skipped (no login)"],
    ],
    [
      "every provider skipped",
      receipt({ codex: { status: "skipped", reason: "no login" } }),
      ["at least one must"],
      ["codex was skipped"],
    ],
    ["a regression", receipt({ claude: ran({ a: "1/3" }, { a: "3/3" }) }), ["routes worse"], []],
    [
      "a case no sample graded",
      receipt({ claude: ran({ a: "0/0" }, { a: "3/3" }) }),
      [],
      ["graded no sample of a"],
    ],
    [
      "a waived regression",
      receipt({ claude: ran({ a: "1/3" }, { a: "3/3" }) }, { waived: "provider outage" }),
      [],
      ["waived: provider outage"],
    ],
  ] as const)("reports %s", (_case, receipts, errors, warnings) => {
    const result = checkReceipts([skill], receipts);
    expect(result.errors).toHaveLength(errors.length);
    errors.forEach((text, index) => expect(result.errors[index]).toContain(text));
    warnings.forEach((text, index) => expect(result.warnings[index]).toContain(text));
  });
});
