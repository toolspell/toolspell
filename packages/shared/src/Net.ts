// Adapted from T3 Code (MIT): packages/shared/src/Net.ts.
// @effect-diagnostics nodeBuiltinImport:off -- probing a port needs a real listener.
import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

class NetError extends Schema.TaggedError<NetError>()("NetError", {
  host: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Could not reserve a port on ${this.host}.`;
  }
}

class NetListenError extends Schema.TaggedError<NetListenError>()("NetListenError", {
  host: Schema.String,
  port: Schema.Number,
  code: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Cannot listen on ${this.host}:${this.port} (${this.code}).`;
  }
}

const errorCode = (cause: unknown) =>
  Predicate.isObject(cause) &&
  Predicate.hasProperty(cause, "code") &&
  Predicate.isString(cause.code)
    ? cause.code
    : "UNKNOWN";

const isIpv6ProbeHost = (host: string) => {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "::1" || normalized === "::";
};

const closeServer = (server: NodeNet.Server) => {
  try {
    server.close();
  } catch {}
};

export interface NetServiceShape {
  /** Whether a listener could bind `host:port` now; any bind error reads as `false`. */
  readonly canListenOnHost: (port: number, host: string) => Effect.Effect<boolean>;
  /** Like `canListenOnHost`, but only EADDRINUSE yields `false`; other bind errors fail. */
  readonly probeListenOnHost: (
    port: number,
    host: string,
  ) => Effect.Effect<boolean, NetListenError>;
  /** A port the OS picked as free on `host`, released again before it returns. */
  readonly reserveLoopbackPort: (host?: string) => Effect.Effect<number, NetError>;
}

export class NetService extends Context.Service<NetService, NetServiceShape>()(
  "@toolspell/shared/Net/NetService",
) {}

const make = (): NetServiceShape => {
  const probeListenOnHost = (port: number, host: string) =>
    Effect.callback<boolean, NetListenError>((resume) => {
      const server = NodeNet.createServer();
      let settled = false;
      const settle = (effect: Effect.Effect<boolean, NetListenError>) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };
      server.unref();
      server.once("error", (cause) => {
        const code = errorCode(cause);
        // Missing IPv6 addresses or kernel support do not mean the port is occupied.
        if ((code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") && isIpv6ProbeHost(host)) {
          settle(Effect.succeed(true));
          return;
        }
        if (code === "EADDRINUSE") {
          settle(Effect.succeed(false));
          return;
        }
        settle(Effect.fail(new NetListenError({ host, port, code, cause })));
      });
      server.once("listening", () => {
        server.close(() => settle(Effect.succeed(true)));
      });
      server.listen({ host, port });
      return Effect.sync(() => closeServer(server));
    });

  const canListenOnHost = (port: number, host: string) =>
    probeListenOnHost(port, host).pipe(
      Effect.catchTags({ NetListenError: () => Effect.succeed(false) }),
    );

  const reserveLoopbackPort = (host = "127.0.0.1") =>
    Effect.callback<number, NetError>((resume) => {
      const probe = NodeNet.createServer();
      let settled = false;
      const settle = (effect: Effect.Effect<number, NetError>) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };
      probe.once("error", (cause) => settle(Effect.fail(new NetError({ host, cause }))));
      probe.listen(0, host, () => {
        const address = probe.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        probe.close(() =>
          settle(port > 0 ? Effect.succeed(port) : Effect.fail(new NetError({ host }))),
        );
      });
      return Effect.sync(() => closeServer(probe));
    });

  return { canListenOnHost, probeListenOnHost, reserveLoopbackPort };
};

export const layer = Layer.sync(NetService, make);
