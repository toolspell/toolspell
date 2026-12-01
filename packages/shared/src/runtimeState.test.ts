import { assert, describe, it } from "@effect/vitest";

import { resolveHomeDir, type HomeHost } from "./runtimeState.ts";

const installed = { checkout: () => undefined };
const windows: HomeHost = { homedir: () => "C:\\Users\\ada", platform: "win32", ...installed };
const linux: HomeHost = { homedir: () => "/home/ada", platform: "linux", ...installed };
const homeless: HomeHost = {
  homedir: () => {
    throw new Error("no HOME and no passwd entry");
  },
  platform: "linux",
  ...installed,
};
const checkout: HomeHost = { ...linux, checkout: () => "/home/ada/src/toolspell" };
const windowsCheckout: HomeHost = { ...windows, checkout: () => "D:\\src\\toolspell" };

describe("resolveHomeDir", () => {
  // ~ expands to the OS account's home on every platform, and a path needs none.
  it.each([
    { flag: undefined, on: "win32", host: windows, expected: "C:\\Users\\ada\\.toolspell" },
    { flag: "  ", on: "win32", host: windows, expected: "C:\\Users\\ada\\.toolspell" },
    { flag: "~\\data", on: "win32", host: windows, expected: "C:\\Users\\ada\\data" },
    { flag: "~/data", on: "win32", host: windows, expected: "C:\\Users\\ada\\data" },
    { flag: "D:\\toolspell", on: "win32", host: windows, expected: "D:\\toolspell" },
    { flag: undefined, on: "linux", host: linux, expected: "/home/ada/.toolspell" },
    { flag: "~", on: "linux", host: linux, expected: "/home/ada" },
    { flag: "~/data", on: "linux", host: linux, expected: "/home/ada/data" },
    {
      flag: "/srv/toolspell",
      on: "linux without a home",
      host: homeless,
      expected: "/srv/toolspell",
    },
    // A checkout never defaults to the live ~/.toolspell, but an explicit home still wins.
    {
      flag: undefined,
      on: "linux in a checkout",
      host: checkout,
      expected: "/home/ada/src/toolspell/.toolspell",
    },
    {
      flag: "",
      on: "linux in a checkout",
      host: checkout,
      expected: "/home/ada/src/toolspell/.toolspell",
    },
    {
      flag: "~/.toolspell",
      on: "linux in a checkout",
      host: checkout,
      expected: "/home/ada/.toolspell",
    },
    {
      flag: undefined,
      on: "win32 in a checkout",
      host: windowsCheckout,
      expected: "D:\\src\\toolspell\\.toolspell",
    },
  ])("resolves $flag on $on to $expected", ({ flag, host, expected }) => {
    assert.strictEqual(resolveHomeDir(flag, host), expected);
  });
});
