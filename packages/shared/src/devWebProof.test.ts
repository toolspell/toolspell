import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as DevWebProof from "./devWebProof.ts";

describe("dev web proof", () => {
  it.effect("is valid only for the secret and challenge it was derived from", () =>
    Effect.gen(function* () {
      const proof = yield* DevWebProof.derive("secret", "challenge-1");

      assert.isTrue(yield* DevWebProof.isValid("secret", "challenge-1", proof));
      assert.isTrue(yield* DevWebProof.isValid("secret", "challenge-1", `${proof}\n`));
      assert.isFalse(yield* DevWebProof.isValid("secret", "challenge-2", proof));
      assert.isFalse(yield* DevWebProof.isValid("other", "challenge-1", proof));
      assert.isFalse(yield* DevWebProof.isValid("secret", "challenge-1", ""));
    }).pipe(Effect.provide(NodeCrypto.layerMac)),
  );
});
