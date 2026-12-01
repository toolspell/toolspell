// Adapted from T3 Code (MIT): apps/web/src/rpc/requestLatencyState.ts.
import type { RpcMethod } from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/** A request the server has not answered for this long gets a warning. */
const SLOW_REQUEST_AFTER = "15 seconds";
const MAX_SLOW_REQUESTS = 256;

export interface SlowRequest {
  readonly method: RpcMethod;
  readonly startedAt: number;
}

/** The requests waiting for an answer longer than `SLOW_REQUEST_AFTER`, oldest first. */
export const makeSlowRequestsAtom = () =>
  Atom.make<ReadonlyArray<SlowRequest>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("toolspell:slow-requests"),
  );

/**
 * Runs a request, listed in `atom` once it waits longer than `SLOW_REQUEST_AFTER` and until it
 * ends however it ends. Streams are not requests: they stay open by design.
 */
export const trackRequestLatency = Effect.fn("RequestLatency.track")(function* <A, E, R>(
  request: Effect.Effect<A, E, R>,
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Writable<ReadonlyArray<SlowRequest>>,
  method: RpcMethod,
) {
  // Each request is its own entry, so two of the same method stay apart.
  const slow: SlowRequest = { method, startedAt: yield* Clock.currentTimeMillis };
  const warning = yield* Effect.sleep(SLOW_REQUEST_AFTER).pipe(
    Effect.andThen(
      Effect.sync(() =>
        registry.update(atom, (requests) => [...requests, slow].slice(-MAX_SLOW_REQUESTS)),
      ),
    ),
    Effect.forkChild,
  );
  const answered = Fiber.interrupt(warning).pipe(
    Effect.andThen(
      Effect.sync(() =>
        registry.update(atom, (requests) =>
          requests.includes(slow) ? requests.filter((request) => request !== slow) : requests,
        ),
      ),
    ),
  );
  return yield* request.pipe(Effect.ensuring(answered));
});
