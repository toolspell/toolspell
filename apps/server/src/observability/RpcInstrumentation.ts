// Adapted from T3 Code (MIT): apps/server/src/observability/RpcInstrumentation.ts and Metrics.ts.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

const rpcRequestsTotal = Metric.counter("toolspell_rpc_requests_total", {
  description: "RPC requests handled by the WebSocket RPC server, by method and outcome.",
  incremental: true,
});

const rpcRequestDuration = Metric.timer("toolspell_rpc_request_duration", {
  description: "RPC request handling duration, by method; a stream counts until it ends.",
});

const outcomeOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? "success" : Exit.hasInterrupts(exit) ? "interrupt" : "failure";

/** Add after `RpcAuthorization`, so it wraps authorization and records rejected calls too. */
export class RpcInstrumentation extends RpcMiddleware.Service<RpcInstrumentation>()(
  "toolspell/observability/RpcInstrumentation",
) {}

export const layer = Layer.succeed(RpcInstrumentation)((effect, { rpc }) => {
  const method = rpc._tag;
  // Monotonic time ignores clock corrections; the exit finalizer counts interruptions.
  const measured = Effect.flatMap(Clock.monotonicTimeNanos, (startedAt) =>
    Effect.onExit(effect, (exit) =>
      Effect.gen(function* () {
        const elapsed = Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt);
        yield* Metric.update(Metric.withAttributes(rpcRequestDuration, { method }), elapsed);
        yield* Metric.update(
          Metric.withAttributes(rpcRequestsTotal, { method, outcome: outcomeOf(exit) }),
          1,
        );
      }),
    ),
  );
  // The ambient span is the socket's `GET /ws` request, open for the whole connection. Parenting
  // every call to it grows one trace without bound, so each call starts its own trace, linked to
  // the socket's.
  return Effect.currentParentSpan.pipe(
    Effect.option,
    Effect.flatMap((connection) =>
      measured.pipe(
        Effect.withSpan(`ws.rpc.${method}`, {
          root: true,
          links: Option.match(connection, {
            onNone: () => [],
            onSome: (span) => [{ span, attributes: {} }],
          }),
          attributes: {
            "rpc.transport": "websocket",
            "rpc.system": "effect-rpc",
            "rpc.method": method,
          },
        }),
      ),
    ),
  );
});
