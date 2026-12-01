import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const exit = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ app: { getVersion: () => "1.2.3", exit } }));

import { exitWithVersion } from "./ElectronApp.ts";

const failingWith = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

describe("exitWithVersion", () => {
  it("prints the version and exits with 0", () => {
    exit.mockClear();
    const written: Array<string> = [];
    exitWithVersion((text) => written.push(text));
    assert.deepStrictEqual(written, ["1.2.3\n"]);
    assert.deepStrictEqual(exit.mock.calls, [[0]]);
  });

  it("still exits with 0 when the reader closed the pipe", () => {
    exit.mockClear();
    exitWithVersion(failingWith("EPIPE"));
    assert.deepStrictEqual(exit.mock.calls, [[0]]);
  });

  it("does not hide another write error", () => {
    exit.mockClear();
    assert.throws(() => exitWithVersion(failingWith("EIO")), "EIO");
    assert.deepStrictEqual(exit.mock.calls, []);
  });
});
