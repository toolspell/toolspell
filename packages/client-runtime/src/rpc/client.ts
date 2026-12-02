// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/client.ts.
import { EnvironmentId } from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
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
 * Runs `open` on each session as it goes live, and again when the app comes back into view, so a
 * read follows the supervisor to a replacement and catches up on what a sleeping device missed.
 * Nothing is emitted while there is no session.
 */
export const followSessions = <A, E>(open: (client: RpcProtocolClient) => Stream.Stream<A, E>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
      const comingBack = wakeups.changes.pipe(
        Stream.filter((reason) => reason === "application-active"),
      );
      return SubscriptionRef.changes(supervisor.session).pipe(
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () => Stream.empty,
            // Inside the session's part, so a wakeup restarts the read on this session only.
            onSome: (session) =>
              Stream.merge(Stream.make("live"), comingBack).pipe(
                Stream.switchMap(() =>
                  open(session.client).pipe(
                    // A lost session interrupts its streams first; the next session reopens the read.
                    Stream.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
                    ),
                  ),
                ),
              ),
          }),
        ),
      );
    }),
  );
