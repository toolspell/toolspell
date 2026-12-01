import { describe, expect, it } from "vite-plus/test";

import { resolveVersionMismatch } from "./versionSkew.ts";

describe("resolveVersionMismatch", () => {
  it.each([
    { client: "0.0.34", server: "0.0.33", mismatch: true },
    { client: "0.0.34", server: "0.0.34", mismatch: false },
    { client: "0.0.34", server: "0.0.35", mismatch: false },
    { client: "0.0.34", server: "0.0.34-rc.1", mismatch: false },
    { client: "0.0.34-nightly.20261201", server: "0.0.34-nightly.20261130", mismatch: true },
    { client: "0.0.34-nightly.20261201", server: "0.0.34-nightly.20261202", mismatch: false },
    { client: "0.0.34", server: "dev", mismatch: true },
    { client: "0.0.34", server: " ", mismatch: false },
  ])("client $client, server $server: mismatch $mismatch", ({ client, server, mismatch }) => {
    expect(resolveVersionMismatch(server, client)).toEqual(
      mismatch ? { clientVersion: client, serverVersion: server } : null,
    );
  });
});
