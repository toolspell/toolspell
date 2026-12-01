// Adapted from T3 Code (MIT): apps/server/src/auth/EnvironmentAuthPolicy.ts and auth/utils.ts.
// @effect-diagnostics nodeBuiltinImport:off - classifies the bind address with node:net's IP parsers.
import type { ServerAuthDescriptor, ServerAuthPolicy } from "@toolspell/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeNet from "node:net";

import { ServerConfig, type ServerConfigShape } from "../config.ts";

export class EnvironmentAuthPolicy extends Context.Service<
  EnvironmentAuthPolicy,
  { readonly getDescriptor: Effect.Effect<ServerAuthDescriptor> }
>()("toolspell/auth/EnvironmentAuthPolicy") {}

/**
 * Whether a server bound to `host` listens only on this machine. Only a loopback literal or
 * `localhost` counts: Node listens on every interface for an empty host, and any other name
 * resolves through DNS.
 */
const isLoopbackHost = (host: string) => {
  const address = host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/u, "");
  return (
    address === "localhost" ||
    address === "::1" ||
    (NodeNet.isIPv4(address) && address.startsWith("127."))
  );
};

/** The auth policy a server started with this mode and host runs under. */
const resolveServerAuthPolicy = (
  config: Pick<ServerConfigShape, "mode" | "host">,
): ServerAuthPolicy => {
  if (!isLoopbackHost(config.host)) return "remote-reachable";
  return config.mode === "desktop" ? "desktop-managed-local" : "loopback-browser";
};

/** Whether a server under this descriptor takes pairing links, from Settings or `toolspell pair`. */
export const acceptsPairingLinks = (descriptor: ServerAuthDescriptor) =>
  descriptor.bootstrapMethods.includes("one-time-token");

export const layer = Layer.effect(
  EnvironmentAuthPolicy,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const policy = resolveServerAuthPolicy(config);
    const descriptor: ServerAuthDescriptor = {
      policy,
      bootstrapMethods:
        policy === "desktop-managed-local"
          ? ["desktop-bootstrap"]
          : config.mode === "desktop"
            ? ["desktop-bootstrap", "one-time-token"]
            : ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    };
    return EnvironmentAuthPolicy.of({ getDescriptor: Effect.succeed(descriptor) });
  }),
);
