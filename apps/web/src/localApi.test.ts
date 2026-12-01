import type { DesktopBridge } from "@toolspell/contracts/desktop";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { localApi } from "./localApi.ts";

/** A window with or without the desktop bridge, recording where links go. */
const stubWindow = (desktop: boolean) => {
  const calls: Array<string> = [];
  const bridge: Partial<DesktopBridge> = {
    openExternal: async (url) => void calls.push(`bridge ${url}`),
  };
  vi.stubGlobal("window", {
    toolspellDesktop: desktop ? bridge : undefined,
    open: (url: string, target: string, features: string) =>
      void calls.push(`open ${url} ${target} ${features}`),
  });
  return calls;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("localApi.shell.openExternal", () => {
  it.each([
    { desktop: true, url: "https://example.com/", calls: ["bridge https://example.com/"] },
    {
      desktop: false,
      url: "https://example.com/",
      calls: ["open https://example.com/ _blank noopener,noreferrer"],
    },
  ])("opens through the bridge only in desktop (desktop: $desktop)", async (row) => {
    const calls = stubWindow(row.desktop);
    await localApi.shell.openExternal(row.url);
    expect(calls).toEqual(row.calls);
  });

  it.each(["javascript:alert(1)", "file:///etc/passwd", "not a url"])(
    "refuses %s in a browser",
    async (url) => {
      const calls = stubWindow(false);
      await expect(localApi.shell.openExternal(url)).rejects.toThrow(
        "Only http and https links open in the browser.",
      );
      expect(calls).toEqual([]);
    },
  );
});
