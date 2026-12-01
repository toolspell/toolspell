// Adapted from T3 Code (MIT): apps/desktop/src/window/RemoteRequestHeaders.test.ts.
import { assert, describe, it } from "@effect/vitest";

import {
  stripDesktopOriginHeaders,
  type MainWindowRequestHeaderPolicy,
} from "./RemoteRequestHeaders.ts";

const packagedPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "toolspell://app",
  mainWebContentsId: 42,
  devServerOrigin: undefined,
  isDevelopment: false,
};

const devPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "toolspell-dev://app",
  mainWebContentsId: 42,
  devServerOrigin: "http://devbox.internal:5733",
  isDevelopment: true,
};

const fromMainFrame = (url: string, requestHeaders: Record<string, string>) => ({
  url,
  webContentsId: 42,
  frame: { parent: null },
  requestHeaders,
});

describe("stripDesktopOriginHeaders", () => {
  it.each([
    "http://127.0.0.1:3884/api/auth/session",
    "ws://127.0.0.1:3884/ws?ticket=abc",
    "https://remote.example.com/.well-known/toolspell/environment",
    "wss://remote.example.com/ws?ticket=abc",
  ])("strips Origin and Sec-Fetch-* from a packaged window's request to %s", (url) => {
    const headers = stripDesktopOriginHeaders(
      packagedPolicy,
      fromMainFrame(url, {
        Origin: "toolspell://app",
        "Sec-Fetch-Site": "cross-site",
        "sec-fetch-mode": "cors",
        Authorization: "Bearer secret",
      }),
    );
    assert.deepStrictEqual(headers, { Authorization: "Bearer secret" });
  });

  it("strips a WebSocket upgrade's origin, which comes from no frame", () => {
    const headers = stripDesktopOriginHeaders(packagedPolicy, {
      url: "ws://127.0.0.1:3884/ws",
      webContentsId: 42,
      frame: null,
      requestHeaders: { origin: "toolspell://app", Upgrade: "websocket" },
    });
    assert.deepStrictEqual(headers, { Upgrade: "websocket" });
  });

  it.each([
    "http://localhost:3884/health",
    "http://127.0.0.1:3884/health",
    "http://[::1]:3884/health",
    "ws://127.0.0.1:5733/",
    "ws://devbox.internal:5733/",
  ])("keeps a development window's headers to its own machine and Vite: %s", (url) => {
    assert.isUndefined(
      stripDesktopOriginHeaders(devPolicy, fromMainFrame(url, { Origin: "toolspell-dev://app" })),
    );
  });

  it("strips a development window's headers to another machine", () => {
    assert.deepStrictEqual(
      stripDesktopOriginHeaders(
        devPolicy,
        fromMainFrame("https://remote.example.com/api/auth/session", {
          Origin: "toolspell-dev://app",
          Accept: "application/json",
        }),
      ),
      { Accept: "application/json" },
    );
  });

  it.each([
    { name: "a sandboxed frame's null origin", webContentsId: 42, parent: null, origin: "null" },
    { name: "a subframe", webContentsId: 42, parent: {}, origin: "toolspell://app" },
    { name: "another window", webContentsId: 99, parent: null, origin: "toolspell://app" },
    { name: "no origin", webContentsId: 42, parent: null, origin: undefined },
  ])("leaves $name alone", ({ webContentsId, parent, origin }) => {
    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "http://127.0.0.1:3884/api/auth/session",
        webContentsId,
        frame: { parent },
        requestHeaders: origin === undefined ? {} : { Origin: origin },
      }),
    );
  });
});
