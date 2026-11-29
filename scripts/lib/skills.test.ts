import { describe, expect, it } from "vite-plus/test";

import { listedFields } from "./skills.ts";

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
