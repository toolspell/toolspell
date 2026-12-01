// The policy and caching headers the web client is served with: by the server over HTTP, and by
// the desktop app over its custom scheme.
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";

// A browser ends a script at `</script` followed by whitespace, `/` or `>`, whatever comes next.
const SCRIPT_ELEMENT = /<script\b([^>]*)>([\s\S]*?)<\/script(?:[\t\n\f\r /][^>]*)?>/gi;
const SRC_ATTRIBUTE = /(?:^|\s)src\s*=/i;

/**
 * Hash sources for a page's inline scripts, whatever their attributes: the theme boot script, and
 * in development Vite's `<script type="module">` refresh preamble. A script with `src` runs only
 * from an allowed origin, so it needs no hash.
 */
export const inlineScriptSources = Effect.fn("webClientHeaders.inlineScriptSources")(function* (
  html: string,
) {
  const digest = yield* Digest.Digest;
  const scripts = Array.from(html.matchAll(SCRIPT_ELEMENT)).flatMap(
    ([, attributes = "", script = ""]) =>
      script.length === 0 || SRC_ATTRIBUTE.test(attributes) ? [] : [script],
  );
  return yield* Effect.forEach(scripts, (script) =>
    // Browsers hash the text after the HTML parser turned CRLF into LF.
    digest
      .digest(Digest.sha256, new TextEncoder().encode(script.replace(/\r\n?/g, "\n")))
      .pipe(Effect.map((hash) => `'sha256-${Base64.encode(hash)}'`)),
  );
});

export interface ContentSecurityPolicyInput {
  /** The page's inline scripts, from `inlineScriptSources`. */
  readonly scriptSources: ReadonlyArray<string>;
  /** What the page may connect to besides its own origin. */
  readonly connectSources: ReadonlyArray<string>;
}

// Inline style attributes come from React and Base UI, so styles allow them. An inline script
// runs only when the page shipped it, by hash.
export const contentSecurityPolicy = (input: ContentSecurityPolicyInput) =>
  [
    "default-src 'self'",
    ["script-src 'self'", ...input.scriptSources].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    ["connect-src 'self'", ...input.connectSources].join(" "),
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");

/** Connect sources for environments on other origins: each one's HTTP API and its WebSocket. */
export const environmentConnectSources = (origins: ReadonlyArray<string>) =>
  origins.flatMap((origin) => {
    const url = new URL(origin);
    return [url.origin, `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`];
  });

// Vite names each file it emits under assets/ by its content, so a new build means new URLs.
// A file copied from the web app's public/ keeps its name; never put one in public/assets/.
const HASHED_ASSET_PATH = /^\/assets\/.+-[\w-]{8}\.[^/]+$/;

/** Hashed assets are cached for good; pages and every other file are checked again each time. */
export const cacheControl = (pathname: string) =>
  HASHED_ASSET_PATH.test(pathname) ? "public, max-age=31536000, immutable" : "no-cache";
