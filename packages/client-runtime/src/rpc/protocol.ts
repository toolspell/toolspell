// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/protocol.ts.
import { ToolspellRpcs } from "@toolspell/contracts";
import type * as Effect from "effect/Effect";
import * as RpcClient from "effect/rpc/RpcClient";

export const makeRpcProtocolClient = RpcClient.make(ToolspellRpcs, { flatten: true });
export type RpcProtocolClient = Effect.Success<typeof makeRpcProtocolClient>;

// The client pings every 5 seconds and any frame that decodes to a message counts as an answer,
// each part of a split frame included. A server busy for a few seconds can miss some, so only this
// long a silence drops the socket.
export const PING_TIMEOUT = "15 seconds";
