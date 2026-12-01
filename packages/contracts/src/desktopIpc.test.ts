import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DesktopExternalUrl } from "./desktopIpc.ts";

const decodeExternalUrl = Schema.decodeUnknownOption(DesktopExternalUrl);

describe("DesktopExternalUrl", () => {
  it.each([
    ["https://example.com/a b", "https://example.com/a%20b"],
    ["http://localhost:3000", "http://localhost:3000/"],
    ["file:///etc/passwd", undefined],
    ["javascript:alert(1)", undefined],
    ["vscode://file/x", undefined],
    ["not a url", undefined],
    [42, undefined],
    [`https://example.com/${"a".repeat(9_000)}`, undefined],
  ])("decodes %j", (raw, expected) => {
    assert.strictEqual(
      Option.getOrUndefined(Option.map(decodeExternalUrl(raw), (url) => url.href)),
      expected,
    );
  });
});
