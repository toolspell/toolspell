import { describe, expect, it } from "vite-plus/test";

import { listedFields, parseYamlFields, setDescription, type Skill, unroutable } from "./skills.ts";

describe("listedFields", () => {
  it.each([
    [
      "plain fields",
      "---\nname: a\ndescription: Does a.\n---\nbody",
      { name: "a", description: "Does a." },
    ],
    [
      "a block description and metadata the model never sees",
      "---\ndescription: |\n  Line one.\n  Line two: more.\nmetadata:\n  author: someone\nname: b\n---",
      { name: "b", description: "Line one. Line two: more." },
    ],
    [
      "when_to_use and a short description",
      "---\nname: c\ndescription: 'Quoted.'\nwhen_to_use: On c.\nmetadata:\n  short-description: C\n---",
      {
        name: "c",
        description: "Quoted.",
        when_to_use: "On c.",
        "metadata.short-description": "C",
      },
    ],
  ] as const)("reads %s", (_case, text, fields) => {
    expect(listedFields(text)).toEqual(fields);
  });
});

describe("parseYamlFields", () => {
  it("reads a nested value, not a comment that names the same key", () => {
    const yaml = "# allow_implicit_invocation: false\npolicy:\n  allow_implicit_invocation: true\n";
    expect(parseYamlFields(yaml)["policy.allow_implicit_invocation"]).toBe("true");
  });
});

describe("setDescription", () => {
  it.each([
    ["a plain description", "---\nname: a\ndescription: Old.\n---\nbody", "Shorter."],
    ["quotes", "---\nname: a\ndescription: Old.\n---", 'Use: inspect "stack".'],
    ["replacement tokens", "---\nname: a\ndescription: Old.\n---", "Use $$ and $& as text."],
    [
      "a block description",
      "---\ndescription: |\n  Old one.\n  Old two.\nmetadata:\n  x: y\nname: b\n---",
      "Use: when asked.",
    ],
  ] as const)("replaces %s and keeps the rest", (_case, text, description) => {
    const next = setDescription(text, description);
    expect(listedFields(next).description).toBe(description);
    expect(next.replace(/^description:.*$/m, "")).toBe(
      text.replace(/^description:.*(\n {2}.*)*$/m, ""),
    );
  });
});

describe("unroutable", () => {
  const skill = (id: string, manual: boolean): Skill => ({
    id,
    file: `.agents/skills/${id}/SKILL.md`,
    listed: { name: id, description: "Does things." },
    upstream: undefined,
    manual,
  });
  const skills = [skill("routed", false), skill("by-hand", true)];

  it.each([
    ["a routed skill", "routed", []],
    [
      "a manual skill",
      "by-hand",
      ["by-hand is manual: no agent routes to it, so it has no routing eval."],
    ],
    ["an unknown id", "typo", ["typo: no such skill."]],
  ] as const)("explains %s", (_case, id, reasons) => {
    expect(unroutable([id], skills)).toEqual(reasons);
  });
});
