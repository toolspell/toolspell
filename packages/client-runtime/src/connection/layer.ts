// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/layer.ts.
import * as Layer from "effect/Layer";

import * as RpcSession from "../rpc/session.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionResolver from "./resolver.ts";

/**
 * The connection services, built once per app. Platforms provide what they need: an HTTP
 * client, a WebSocket constructor, network reports, and connection wakeups.
 */
export const layer = EnvironmentRegistry.layer.pipe(
  Layer.provide(Layer.mergeAll(ConnectionResolver.layer, RpcSession.layer)),
);
