// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/wakeups.ts.
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

/**
 * A platform hint that a connection may have died unseen: the app came back into view
 * (`application-active`), or the device moved to another network (`network-changed`). Both start
 * the retry ladder over.
 */
export type ConnectionWakeup = "application-active" | "network-changed";

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  { readonly changes: Stream.Stream<ConnectionWakeup> }
>()("@toolspell/client-runtime/connection/wakeups/ConnectionWakeups") {}

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, ConnectionWakeups.of(service));
