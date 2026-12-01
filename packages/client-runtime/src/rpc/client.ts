// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/client.ts.
import { EnvironmentId } from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcProtocolClient } from "./protocol.ts";

/** No live session; `environmentId` is absent while the primary environment has not answered. */
export class EnvironmentRpcUnavailableError extends Schema.TaggedError<EnvironmentRpcUnavailableError>()(
  "EnvironmentRpcUnavailableError",
  { environmentId: Schema.optional(EnvironmentId) },
) {
  override get message() {
    return "The Toolspell server is not connected. Try again once it is back.";
  }
}

/**
 * The live session's client. Fails while there is none: reconnecting never replays a call, so a
 * caller learns at once and retries itself (commands are idempotent by `commandId`).
 */
export const currentClient = Effect.fn("EnvironmentRpc.currentClient")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const session = yield* SubscriptionRef.get(supervisor.session);
  if (Option.isNone(session)) {
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
    });
  }
  return session.value.client;
});

/**
 * Runs `open` on each session as it goes live, so a read follows the supervisor to a
 * replacement. Nothing is emitted while there is no session.
 */
export const followSessions = <A, E>(open: (client: RpcProtocolClient) => Stream.Stream<A, E>) =>
  Stream.unwrap(
    EnvironmentSupervisor.EnvironmentSupervisor.pipe(
      Effect.map((supervisor) =>
        SubscriptionRef.changes(supervisor.session).pipe(
          Stream.changes,
          Stream.switchMap(
            Option.match({
              onNone: () => Stream.empty,
              // A lost session interrupts its client's streams before the supervisor clears it;
              // that ends this session's part, and the next session opens the read again.
              onSome: (session) =>
                open(session.client).pipe(
                  Stream.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
                  ),
                ),
            }),
          ),
        ),
      ),
    ),
  );
