import { describe, expect, it } from "vite-plus/test";

import { fixEmDashes } from "./fix-agent-docs.ts";

describe("fixEmDashes", () => {
  it.each([
    ["an empty table cell", "| 0 | Success | — |", "| 0 | Success | - |"],
    ["adjacent empty cells", "| — | — |", "| - | - |"],
    ["a code term in a list", "- `models` — shared types", "- `models`: shared types"],
    ["a bold term in a list", "  * **Sync** — link PRs", "  * **Sync**: link PRs"],
    ["a numbered item", "7. **Sync** — link PRs", "7. **Sync**: link PRs"],
    ["prose, left for a rewrite", "works — see below", "works — see below"],
    ["a plain list item, left for a rewrite", "- start — then stop", "- start — then stop"],
  ] as const)("handles %s", (_case, text, fixed) => {
    expect(fixEmDashes(text)).toBe(fixed);
  });
});
