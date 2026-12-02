// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/client.ts.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

import { isProtocolDefect } from "../errors/transport.ts";

const RESUBSCRIBE_BASE_DELAY_MS = 250;
const MAX_RESUBSCRIBE_DELAY_MS = 30_000;

const resubscribeDelay = (retries: number) =>
  Duration.millis(Math.min(RESUBSCRIBE_BASE_DELAY_MS * 2 ** retries, MAX_RESUBSCRIBE_DELAY_MS));

// Only a transport failure and a full server buffer heal by themselves. Undecodable protocol data
// (an `RpcClientDefect`, as after a server update the client does not understand), a denial, or a
// server defect would fail again the same way, so they end the stream and the page shows it.
const isTransient = (error: unknown) =>
  (Predicate.isTagged(error, "RpcClientError") && !isProtocolDefect(error)) ||
  Predicate.isTagged(error, "LiveStreamBufferError");

/**
 * Resubscribes after a dropped socket, once it is back, and after the server ended a stream this
 * client read too slowly; the view resumes from its cursor. The delay doubles from 250 ms up to 30
 * seconds and starts over only when the stream does, as on a new session or a wakeup. Any other
 * failure ends the stream.
 */
export const resubscribeOnTransientFailure = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Stream.suspend(() => {
    // Not reset by a first value: a busy server can end a resumed stream right after its replay.
    let retries = 0;
    const subscribe = (): Stream.Stream<A, E, R> =>
      stream.pipe(
        Stream.catch((error) =>
          isTransient(error)
            ? Stream.fromEffect(Effect.sleep(resubscribeDelay(retries++))).pipe(
                Stream.drain,
                Stream.concat(Stream.suspend(subscribe)),
              )
            : Stream.fail(error),
        ),
      );
    return subscribe();
  });
