import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";

import { inlineScriptSources } from "./webClientHeaders.ts";

// What a browser computes for each script's text.
const BOOT = "'sha256-HWJmK22GE8bxWlhwDDLrv+tra1MCoS4w8uHujufVXjs='";
const REFRESH_PREAMBLE = "'sha256-IPXVvassB8MuaOzz4dbd/PjQIX5r16/kB0CN9qZZ3F8='";
const PREAMBLE = `import RefreshRuntime from "/@react-refresh";\nRefreshRuntime.injectIntoGlobalHook(window);`;

describe("inlineScriptSources", () => {
  it.effect.each([
    {
      name: "an attribute-less script, with CRLF read as LF",
      html: "<script>\r\n  boot();\r\n</script>",
      hashes: [BOOT],
    },
    {
      name: "Vite's module preamble, whatever its attributes",
      html: `<script type="module">${PREAMBLE}</script>`,
      hashes: [REFRESH_PREAMBLE],
    },
    {
      name: "no script that loads from src, or is empty",
      html: `<script type="module" src="/@vite/client"></script><script></script><SCRIPT>\n  boot();\n</SCRIPT>`,
      hashes: [BOOT],
    },
    {
      name: "scripts whose end tags carry whitespace, attributes or a slash, as browsers allow",
      html: "<script>\n  boot();\n</script\t\n bar><script>\n  boot();\n</script/>",
      hashes: [BOOT, BOOT],
    },
  ])("hashes $name", ({ html, hashes }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* inlineScriptSources(html), hashes);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
