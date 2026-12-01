// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/connectivity.ts.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

import type { NetworkStatus } from "./model.ts";

/** What the device reports about its network. Reports are hints: an offline one is often wrong. */
export class Connectivity extends Context.Service<
  Connectivity,
  {
    readonly status: Effect.Effect<NetworkStatus>;
    readonly changes: Stream.Stream<NetworkStatus>;
  }
>()("@toolspell/client-runtime/connection/connectivity") {}

export const layer = (service: Connectivity["Service"]) =>
  Layer.succeed(Connectivity, Connectivity.of(service));
