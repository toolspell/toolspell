import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { isProtocolDefect } from "../errors/transport.ts";

const RESUBSCRIBE_DELAY = "1 second";

// Only a transport failure and a full server buffer heal by themselves. Undecodable protocol data
// (an `RpcClientDefect`, as after a server update the client does not understand), a denial, or a
// server defect would fail again the same way, so they end the stream and the page shows it.
const isTransient = (error: unknown) =>
  (Predicate.isTagged(error, "RpcClientError") && !isProtocolDefect(error)) ||
  Predicate.isTagged(error, "LiveStreamBufferError");

/**
 * Resubscribes after a dropped socket, once it is back, and after the server ended a stream this
 * client read too slowly; the view resumes from its cursor. Any other failure ends the stream.
 */
export const resubscribeOnTransientFailure = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Stream.retry(
    stream,
    Schedule.spaced(RESUBSCRIBE_DELAY).pipe(Schedule.while(({ input }) => isTransient(input))),
  );
