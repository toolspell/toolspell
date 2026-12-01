import {
  AuthorizationError,
  RPC_REQUIRED_SCOPES,
  RpcAuthorization,
  type AuthScope,
  type RpcMethod,
} from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Authenticating the socket is not enough: every call is checked against its method's scope. */
export const requiredScopeFor = (method: string): AuthScope =>
  // An unknown method fails closed: only admins may call it.
  Object.hasOwn(RPC_REQUIRED_SCOPES, method) ? RPC_REQUIRED_SCOPES[method as RpcMethod] : "admin";

/**
 * Checks each call of a socket's session. Its expiry is read from the wall clock on every call:
 * the timer that closes the socket stands still while the machine sleeps.
 */
export const layer = (session: {
  readonly scopes: ReadonlyArray<AuthScope>;
  readonly expiresAt: number;
}) =>
  Layer.succeed(RpcAuthorization)((effect, { rpc }) => {
    const requiredScope = requiredScopeFor(rpc._tag);
    if (!session.scopes.includes(requiredScope)) {
      return Effect.fail(
        new AuthorizationError({
          message: `This device is not allowed to do that. It needs the "${requiredScope}" permission.`,
          requiredScope,
        }),
      );
    }
    return Effect.flatMap(Clock.currentTimeMillis, (now) =>
      now < session.expiresAt
        ? effect
        : Effect.fail(
            new AuthorizationError({
              message: "This device's session expired. Pair it again.",
              requiredScope,
            }),
          ),
    );
  });
