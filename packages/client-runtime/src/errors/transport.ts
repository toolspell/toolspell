// Adapted from T3 Code (MIT): packages/client-runtime/src/errors/transport.ts.
import * as Predicate from "effect/Predicate";

// Failures of the wire itself. Their text names sockets, URLs, and decoders, which tells a user
// nothing; the connection status already shows what they can do.
const TRANSPORT_ERROR_TAGS: ReadonlySet<string> = new Set([
  "RpcClientError",
  "HttpClientError",
  "SocketError",
]);

const TRANSPORT_ERROR_PATTERNS = [
  /\bSocketCloseError\b/i,
  /\bSocketOpenError\b/i,
  /\bSocket is not connected\b/i,
  /\bClientProtocolError\b/i,
  /\bRpcClientError\b/i,
  /\bping timeout\b/i,
  /\bTransport error\b/i,
] as const;

const isTransportConnectionErrorMessage = (message: string) =>
  TRANSPORT_ERROR_PATTERNS.some((pattern) => pattern.test(message.trim()));

/**
 * Protocol data this client could not decode, as after a server update it does not understand.
 * The wire works, so retrying or reconnecting fails the same way; only an update helps.
 */
export const isProtocolDefect = (error: unknown): boolean =>
  Predicate.isTagged(error, "RpcClientError") &&
  Predicate.isTagged((error as { readonly reason?: unknown }).reason, "RpcClientDefect");

/** Whether an error is about the connection rather than the request, so its text stays hidden. */
export const isTransportError = (error: unknown): boolean =>
  (Predicate.hasProperty(error, "_tag") &&
    typeof error._tag === "string" &&
    TRANSPORT_ERROR_TAGS.has(error._tag) &&
    !isProtocolDefect(error)) ||
  (Predicate.hasProperty(error, "message") &&
    typeof error.message === "string" &&
    isTransportConnectionErrorMessage(error.message));
