// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/wakeups.ts.
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

/**
 * A platform hint that a connection may have died unseen, such as a tab coming back into view.
 * The supervisor probes a live session and cuts a backoff wait short on each one.
 */
export type ConnectionWakeup = "application-active" | "network-changed";

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  { readonly changes: Stream.Stream<ConnectionWakeup> }
>()("@toolspell/client-runtime/connection/wakeups/ConnectionWakeups") {}

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, ConnectionWakeups.of(service));
