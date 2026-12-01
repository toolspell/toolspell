// The server's port, remembered across launches. Adapted from T3 Code (MIT):
// apps/desktop/src/app/DesktopApp.ts.
import { writeFileStringAtomically } from "@toolspell/shared/atomicWrite";
import * as Net from "@toolspell/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const LOOPBACK = "127.0.0.1";
const FIRST_PORT = 3884;
const PORTS_TO_SCAN = 100;

const RememberedPort = Schema.fromJsonString(
  Schema.Struct({ port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })) }),
);
const decodeRememberedPort = Schema.decodeUnknownOption(RememberedPort);
const encodeRememberedPort = Schema.encodeSync(RememberedPort);

export class DesktopPortUnavailableError extends Schema.TaggedError<DesktopPortUnavailableError>()(
  "DesktopPortUnavailableError",
  {
    host: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `No free port on ${this.host}.`;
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

/**
 * The window's origin, and with it localStorage, includes the port, so a launch reuses the last
 * one while it is free. Otherwise it scans from a fixed port, which stays free more often than
 * one from the OS's ephemeral range.
 */
export const choosePort = Effect.fn("port.choosePort")(function* (
  remembered: Option.Option<number>,
) {
  const net = yield* Net.NetService;
  if (Option.isSome(remembered) && (yield* net.canListenOnHost(remembered.value, LOOPBACK))) {
    return remembered.value;
  }
  for (let port = FIRST_PORT; port < FIRST_PORT + PORTS_TO_SCAN; port += 1) {
    if (Option.contains(remembered, port)) continue;
    if (yield* net.canListenOnHost(port, LOOPBACK)) return port;
  }
  return yield* net
    .reserveLoopbackPort(LOOPBACK)
    .pipe(Effect.mapError((cause) => new DesktopPortUnavailableError({ host: LOOPBACK, cause })));
});
