import { assert, describe, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_HOME_IN_USE } from "@toolspell/contracts/desktop";

import { decideRestart, scheduleRendererReload } from "./restartPolicy.ts";

describe("decideRestart", () => {
  it.each([
    { name: "a first crash", before: 0, answeredForMs: 2_000, failures: 1, delayMs: 500 },
    { name: "a second crash", before: 1, answeredForMs: undefined, failures: 2, delayMs: 1_000 },
    { name: "a long streak", before: 6, answeredForMs: undefined, failures: 7, delayMs: 10_000 },
    { name: "a healthy run", before: 5, answeredForMs: 60_000, failures: 1, delayMs: 500 },
  ])("backs off after $name", ({ before, answeredForMs, failures, delayMs }) => {
    assert.deepStrictEqual(decideRestart(before, { code: 1, answeredForMs }), {
      kind: "restart",
      failures,
      delayMs,
      reportFailure: failures >= 3,
    });
  });

  it("reports the failure from the third restart in a row on", () => {
    const reports = [0, 1, 2, 3].map((before) => {
      const decision = decideRestart(before, { code: null, answeredForMs: undefined });
      return decision.kind === "restart" && decision.reportFailure;
    });
    assert.deepStrictEqual(reports, [false, false, true, true]);
  });

  it("never retries a server refused by the home lock", () => {
    const exit = { code: SERVER_EXIT_CODE_HOME_IN_USE, answeredForMs: undefined };
    assert.deepStrictEqual(decideRestart(0, exit), { kind: "home-in-use" });
  });
});

describe("scheduleRendererReload", () => {
  it.each([
    { name: "a first crash soon", before: [], now: 0, reloadInMs: 500, after: [500] },
    {
      name: "a fourth crash in a minute once the oldest reload ages out",
      before: [500, 1_000, 1_500],
      now: 1_500,
      reloadInMs: 59_000,
      after: [500, 1_000, 1_500, 60_500],
    },
    {
      name: "a fifth crash in a minute once the next oldest ages out",
      before: [500, 1_000, 1_500, 60_500],
      now: 1_600,
      reloadInMs: 59_400,
      after: [500, 1_000, 1_500, 60_500, 61_000],
    },
    {
      name: "a crash exactly a minute after the oldest reload soon",
      before: [500, 1_000, 1_500],
      now: 60_500,
      reloadInMs: 500,
      after: [1_000, 1_500, 61_000],
    },
    {
      name: "a crash just before the oldest reload ages out no sooner than the delay",
      before: [100, 200, 300],
      now: 59_800,
      reloadInMs: 500,
      after: [100, 200, 300, 60_300],
    },
  ])("reloads after $name", ({ before, now, reloadInMs, after }) => {
    assert.deepStrictEqual(scheduleRendererReload(before, now), { reloadInMs, reloads: after });
  });
});
