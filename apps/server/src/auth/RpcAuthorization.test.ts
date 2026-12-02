import { assert, describe, it } from "@effect/vitest";
import { RPC_METHODS, RpcAuthorization } from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import type * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as TestClock from "effect/testing/TestClock";

import * as Authorization from "./RpcAuthorization.ts";
import { requiredScopeFor } from "./RpcAuthorization.ts";

describe("RPC scopes", () => {
  it("access management needs admin, signing out does not, and unknown methods fail closed", () => {
    assert.strictEqual(requiredScopeFor(RPC_METHODS.workspacesSubscribe), "read");
    assert.strictEqual(requiredScopeFor(RPC_METHODS.commandsDispatch), "operate");
    assert.strictEqual(requiredScopeFor(RPC_METHODS.outboxDiscard), "admin");
    assert.strictEqual(requiredScopeFor(RPC_METHODS.authRevokeSession), "admin");
    assert.strictEqual(requiredScopeFor(RPC_METHODS.authSignOut), "read");
    assert.strictEqual(requiredScopeFor("server.somethingNew"), "admin");
  });

  it.effect("a call after the session's expiry fails, even before its socket's timer fires", () =>
    Effect.gen(function* () {
      const authorize = yield* RpcAuthorization;
      // The handler's result is opaque to the middleware.
      const handler = Effect.void as unknown as Effect.Effect<RpcMiddleware.SuccessValue>;
      const call = authorize(handler, {
        rpc: { _tag: RPC_METHODS.workspacesSubscribe },
      } as unknown as Parameters<typeof authorize>[1]);
      yield* call;
      // The wall clock jumps, as after the machine slept; timers have not caught up.
      yield* TestClock.setTime(60_000);
      const expired = yield* Effect.flip(call);
      assert.deepInclude(expired, { _tag: "AuthorizationError", requiredScope: "read" });
    }).pipe(Effect.provide(Authorization.layer({ scopes: ["read"], expiresAt: 60_000 }))),
  );
});
