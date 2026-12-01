// The server's port, remembered across launches. Adapted from T3 Code (MIT):
// apps/desktop/src/app/DesktopApp.ts.
import { writeFileStringAtomically } from "@toolspell/shared/atomicWrite";
import * as Net from "@toolspell/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const LOOPBACK = "127.0.0.1";
/** A listener on any of these with the port would take some connections meant for the server. */
const PROBE_HOSTS = [LOOPBACK, "0.0.0.0", "::"] as const;
const FIRST_PORT = 3884;
const PORTS_TO_SCAN = 100;
const OS_PORT_ATTEMPTS = 5;

const RememberedPort = Schema.fromJsonString(
  Schema.Struct({ port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })) }),
);
const decodeRememberedPort = Schema.decodeUnknownOption(RememberedPort);
const encodeRememberedPort = Schema.encodeSync(RememberedPort);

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

/** The port last remembered in `file`, or none when there is none or it does not parse. */
export const readRememberedPort = Effect.fn("port.readRememberedPort")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(file).pipe(Effect.option);
  return Option.map(Option.flatMap(contents, decodeRememberedPort), (value) => value.port);
});

export const rememberPort = Effect.fn("port.rememberPort")(function* (file: string, port: number) {
  yield* Effect.scoped(
    writeFileStringAtomically({ filePath: file, contents: `${encodeRememberedPort({ port })}\n` }),
  );
});

const isFreeOnEveryHost = Effect.fn("port.isFreeOnEveryHost")(function* (port: number) {
  const net = yield* Net.NetService;
  for (const host of PROBE_HOSTS) {
    if (!(yield* net.canListenOnHost(port, host))) return false;
  }
  return true;
});

/**
 * The window's origin, and with it localStorage, includes the port, so a launch reuses the last
 * one while it is free. Otherwise it scans from a fixed port, which stays free more often than
 * one from the OS's ephemeral range.
 */
export const choosePort = Effect.fn("port.choosePort")(function* (
  remembered: Option.Option<number>,
) {
  if (Option.isSome(remembered) && (yield* isFreeOnEveryHost(remembered.value))) {
    return remembered.value;
  }
  for (let port = FIRST_PORT; port < FIRST_PORT + PORTS_TO_SCAN; port += 1) {
    if (Option.contains(remembered, port)) continue;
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
});
