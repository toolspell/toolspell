// Adapted from T3 Code (MIT): packages/shared/src/desktopReadinessProof.ts.
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

/** The query parameter of `DEV_WEB_PROOF_PATH` that carries the shell's fresh challenge. */
export const DEV_WEB_CHALLENGE_PARAM = "challenge";
export const DEV_WEB_CHALLENGE_MAX_LENGTH = 128;

const utf8 = (value: string) => new TextEncoder().encode(value);

/** What the dev runner's Vite answers to a challenge, keyed by the secret it shares with the shell. */
export const derive = Effect.fn("devWebProof.derive")(function* (
  secret: string,
  challenge: string,
) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, utf8(secret));
  return Hex.encode(yield* mac.sign(key, utf8(`toolspell-dev-web:${challenge}`)));
}, Effect.orDie);

export const isValid = Effect.fn("devWebProof.isValid")(function* (
  secret: string,
  challenge: string,
  proof: string,
) {
  return Mac.timingSafeEqual(utf8(yield* derive(secret, challenge)), utf8(proof.trim()));
});
