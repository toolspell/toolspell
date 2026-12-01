// Payload schemas of the desktop bridge, checked in the Electron main process. The sandboxed
// preload imports only `desktop.ts`, which stays free of Effect.
// Adapted from T3 Code (MIT): packages/contracts/src/ipc.ts.
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import type { DesktopThemeSource as DesktopThemeSourceType } from "./desktop.ts";

export const DesktopThemeSource = Schema.Literals([
  "system",
  "light",
  "dark",
]) satisfies Schema.Codec<DesktopThemeSourceType>;

const EXTERNAL_PROTOCOLS = new Set(["http:", "https:"]);

/** Only http(s) leaves the app: `file:` and custom schemes can start local programs. */
export const DesktopExternalUrl = Schema.String.check(Schema.isMaxLength(8_192)).pipe(
  Schema.decodeTo(
    Schema.URL.check(
      Schema.makeFilter(
        (url) => EXTERNAL_PROTOCOLS.has(url.protocol) || "Only http and https links open outside.",
      ),
    ),
    SchemaTransformation.urlFromString,
  ),
);
