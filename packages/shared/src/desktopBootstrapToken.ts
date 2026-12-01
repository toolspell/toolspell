// Adapted from T3 Code (MIT): packages/shared/src/desktopBootstrapToken.ts.
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";

import { formatSecretToken } from "./secretToken.ts";

/** Previous and current windows cover a token's lifetime; the next one covers clock lag. */
export const DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS = 12 * 60 * 60 * 1000;

const utf8 = (value: string) => new TextEncoder().encode(value);

const windowIndex = (nowMs: number) => Math.floor(nowMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);

// Untraced: an inner step of the named callers below, run up to three times per check.
const deriveToken = Effect.fnUntraced(function* (secret: string, window: number) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, utf8(secret));
  const tag = yield* mac.sign(key, utf8(`toolspell-desktop-bootstrap:${window}`));
  return formatSecretToken("pair", tag);
}, Effect.orDie);

/** The token the desktop app signs in with now, derived from its server run's secret. */
export const currentDesktopBootstrapToken = Effect.fn("desktopBootstrapToken.current")(
  (secret: string, nowMs: number) => deriveToken(secret, windowIndex(nowMs)),
);

export const isValidDesktopBootstrapToken = Effect.fn("desktopBootstrapToken.isValid")(function* (
  secret: string,
  token: string,
  nowMs: number,
) {
  const presented = utf8(token);
  const current = windowIndex(nowMs);
  for (const window of [current - 1, current, current + 1]) {
    if (Mac.timingSafeEqual(utf8(yield* deriveToken(secret, window)), presented)) return true;
  }
  return false;
});
