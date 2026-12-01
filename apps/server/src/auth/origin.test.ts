import { assert, describe, it } from "@effect/vitest";

import { isAllowedOrigin } from "./origin.ts";

const trusted = {
  webOrigin: "http://localhost:28100",
  devAllowedOrigins: ["http://studio.tailnet.test:28100"],
};

describe("isAllowedOrigin", () => {
  it.each([
    {
      name: "the configured web origin",
      origin: trusted.webOrigin,
      host: "127.0.0.1:24100",
      allowed: true,
    },
    {
      name: "a page this server served",
      origin: "http://192.168.1.5:3883",
      host: "192.168.1.5:3883",
      allowed: true,
    },
    {
      name: "a non-browser client without Origin",
      origin: undefined,
      host: "127.0.0.1:3883",
      allowed: true,
    },
    { name: "the desktop app", origin: "toolspell://app", host: "127.0.0.1:3883", allowed: true },
    {
      name: "the desktop app's dev build",
      origin: "toolspell-dev://app",
      host: "127.0.0.1:3883",
      allowed: true,
    },
    {
      name: "a configured extra dev origin",
      origin: "http://studio.tailnet.test:28100",
      host: "127.0.0.1:3883",
      allowed: true,
    },
    {
      name: "a custom scheme naming this server's host",
      origin: "other-app://127.0.0.1:3883",
      host: "127.0.0.1:3883",
      allowed: false,
    },
    {
      name: "another port on the same host",
      origin: "http://127.0.0.1:8080",
      host: "127.0.0.1:3883",
      allowed: false,
    },
    {
      name: "another site",
      origin: "https://evil.example",
      host: "127.0.0.1:3883",
      allowed: false,
    },
    { name: "a malformed Origin", origin: "null", host: "127.0.0.1:3883", allowed: false },
  ])("$name", ({ origin, host, allowed }) => {
    assert.strictEqual(isAllowedOrigin({ origin, host }, trusted), allowed);
  });
});
