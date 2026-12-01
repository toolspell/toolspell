// The server's port for one launch. Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopApp.ts.
import * as Net from "@toolspell/shared/Net";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const LOOPBACK = "127.0.0.1";
/** A listener on any of these with the port would take some connections meant for the server. */
const PROBE_HOSTS = [LOOPBACK, "0.0.0.0", "::"] as const;
const FIRST_PORT = 3884;
const PORTS_TO_SCAN = 100;
const OS_PORT_ATTEMPTS = 5;

export class DesktopPortUnavailableError extends Schema.TaggedError<DesktopPortUnavailableError>()(
  "DesktopPortUnavailableError",
  {
    hosts: Schema.Array(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No port is free on all of ${this.hosts.join(", ")}.`;
  }
}

const isFreeOnEveryHost = Effect.fn("port.isFreeOnEveryHost")(function* (port: number) {
  const net = yield* Net.NetService;
  for (const host of PROBE_HOSTS) {
    if (!(yield* net.canListenOnHost(port, host))) return false;
  }
  return true;
});

/** Scans from a fixed port, which stays free more often than one from the OS's ephemeral range. */
export const choosePort = Effect.gen(function* () {
  for (let port = FIRST_PORT; port < FIRST_PORT + PORTS_TO_SCAN; port += 1) {
    if (yield* isFreeOnEveryHost(port)) return port;
  }
  // The OS picks a port free on loopback; it may still be taken on another interface.
  const net = yield* Net.NetService;
  for (let attempt = 0; attempt < OS_PORT_ATTEMPTS; attempt += 1) {
    const port = yield* net
      .reserveLoopbackPort(LOOPBACK)
      .pipe(
        Effect.mapError((cause) => new DesktopPortUnavailableError({ hosts: PROBE_HOSTS, cause })),
      );
    if (yield* isFreeOnEveryHost(port)) return port;
  }
  return yield* new DesktopPortUnavailableError({ hosts: PROBE_HOSTS });
}).pipe(Effect.withSpan("port.choosePort"));
