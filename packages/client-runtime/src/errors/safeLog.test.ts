// Adapted from T3 Code (MIT): packages/client-runtime/src/errors/safeLog.test.ts.
import { describe, expect, it } from "vite-plus/test";

import { safeErrorLogAttributes } from "./safeLog.ts";

describe("safeErrorLogAttributes", () => {
  it("keeps correlation and stack frames without serializing messages or nested causes", () => {
    const cause = Object.assign(new Error("nested-cause-secret-sentinel"), {
      traceId: "trace-safe-123",
    });
    const error = Object.assign(new Error("outer-error-secret-sentinel", { cause }), {
      _tag: "ProjectRemovalError",
    });
    error.stack = [
      "ProjectRemovalError: outer-error-secret-sentinel",
      "    at removeProject (https://user:password@example.com/project.ts?token=secret#fragment)",
      "    at loadSettings (http://localhost:5173/src/useSettings.ts?t=1730700000000:162:7)",
      "removeAll@https://example.com/app.js?token=secret:12:5",
    ].join("\n");

    const attributes = safeErrorLogAttributes(error);

    expect(attributes).toMatchObject({
      errorType: "error",
      errorName: "Error",
      errorTag: "ProjectRemovalError",
      traceId: "trace-safe-123",
      stack: [
        "    at removeProject (https://example.com/project.ts)",
        "    at loadSettings (http://localhost:5173/src/useSettings.ts:162:7)",
        "removeAll@https://example.com/app.js:12:5",
      ].join("\n"),
    });
    const diagnosticText = Object.values(attributes).map(String).join("\n");
    expect(diagnosticText).not.toContain("outer-error-secret-sentinel");
    expect(diagnosticText).not.toContain("nested-cause-secret-sentinel");
    expect(diagnosticText).not.toContain("user:password");
    expect(diagnosticText).not.toContain("token=secret");
  });

  it("does not trust arbitrary object messages or tags", () => {
    const attributes = safeErrorLogAttributes({
      _tag: "payload-secret-sentinel",
      message: "message-secret-sentinel",
      cause: { traceId: "trace id with unsafe whitespace" },
    });

    expect(attributes).toEqual({ errorType: "object" });
  });

  it("keeps only stack lines whose location it recognizes", () => {
    const error = new Error("login failed");
    error.stack = [
      "Error: login failed",
      "    at Bearer synthetic-secret",
      "    at async fetchSession (https://example.com/app.js?token=secret:4:2)",
      "    at new Promise (<anonymous>)",
      "    at https://example.com/app.js:9:1",
      "    at Object.call [as run] (https://example.com/app.js:3:7) password=secret",
      "    at loadApp (toolspell://app/assets/x.js?token=secret:1:2)",
      "    at toolspell-dev://app/src/main.tsx?t=secret#hash:5:3",
      "    at evil (javascript://app/x.js:1:2)",
    ].join("\n");

    expect(safeErrorLogAttributes(error).stack).toBe(
      [
        "    at async fetchSession (https://example.com/app.js:4:2)",
        "    at new Promise (<anonymous>)",
        "    at https://example.com/app.js:9:1",
        "    at loadApp (toolspell://app/assets/x.js:1:2)",
        "    at toolspell-dev://app/src/main.tsx:5:3",
      ].join("\n"),
    );
  });
});
