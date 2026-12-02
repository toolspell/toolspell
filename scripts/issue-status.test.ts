import { assert, describe, it } from "@effect/vitest";

import { findStatus, parseArgs } from "./issue-status.ts";

const statuses = [
  { id: "IS_1", name: "Backlog" },
  { id: "IS_2", name: "In progress" },
];

describe("parseArgs", () => {
  it.each<[ReadonlyArray<string>, { number: number; name: string }]>([
    [["148", "In progress"], { number: 148, name: "In progress" }],
    [["#148", "In", "progress"], { number: 148, name: "In progress" }],
  ])("%j", (args, expected) => {
    assert.deepStrictEqual(parseArgs(args), expected);
  });

  it.each<[ReadonlyArray<string>]>([[[]], [["148"]], [["abc", "Done"]], [["148x", "Done"]]])(
    "rejects %j with the usage",
    (args) => {
      assert.throws(() => parseArgs(args), /Usage/);
    },
  );
});

describe("findStatus", () => {
  it("matches a name regardless of case and surrounding space", () => {
    assert.strictEqual(findStatus(statuses, "  IN PROGRESS ").id, "IS_2");
  });

  it("lists the choices for an unknown name", () => {
    assert.throws(() => findStatus(statuses, "Doing"), /Backlog, In progress/);
  });
});
