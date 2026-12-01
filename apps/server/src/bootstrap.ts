// Adapted from T3 Code (MIT): apps/server/src/bootstrap.ts.
// @effect-diagnostics nodeBuiltinImport:off - reads and writes inherited pipes the Effect FileSystem cannot open by number.
import { DesktopBackendBootstrap, ServerReady } from "@toolspell/contracts/desktopBootstrap";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeFS from "node:fs";

/** The launcher writes the message before the server starts, so it is there at once. */
const READ_TIMEOUT = Duration.seconds(1);
const MAX_BOOTSTRAP_CHARS = 64 * 1024;

class BootstrapReadError extends Schema.TaggedError<BootstrapReadError>()("BootstrapReadError", {
  fd: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Could not read the launch settings from fd ${this.fd}.`;
  }
}

class BootstrapDecodeError extends Schema.TaggedError<BootstrapDecodeError>()(
  "BootstrapDecodeError",
  { fd: Schema.Number, cause: Schema.Defect() },
) {
  override get message() {
    return `The launch settings on fd ${this.fd} are not valid.`;
  }
}

const decodeBootstrap = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopBackendBootstrap));

/** The text up to the first newline, or all of it when the pipe ends without one. */
const readFirstLine = (fd: number) =>
  Effect.callback<string, BootstrapReadError>((resume) => {
    let text = "";
    const stream = NodeFS.createReadStream("", { fd, encoding: "utf8", autoClose: true });
    const finish = (effect: Effect.Effect<string, BootstrapReadError>) => {
      stream.off("data", onData).off("end", onEnd).off("error", onError);
      stream.destroy();
      resume(effect);
    };
    const onData = (chunk: string | Buffer) => {
      text += String(chunk);
      const end = text.indexOf("\n");
      if ((end === -1 ? text.length : end) > MAX_BOOTSTRAP_CHARS) {
        finish(Effect.fail(new BootstrapReadError({ fd, cause: "The message is too long." })));
      } else if (end !== -1) finish(Effect.succeed(text.slice(0, end)));
    };
    const onEnd = () => finish(Effect.succeed(text));
    const onError = (cause: Error) => finish(Effect.fail(new BootstrapReadError({ fd, cause })));
    stream.on("data", onData).once("end", onEnd).once("error", onError);
    return Effect.sync(() => stream.destroy());
  });

/**
 * A launcher such as the desktop app writes one JSON line to an inherited pipe and closes it: the
 * port, host and home, the fd for the ready signal, and a one-time pairing token. A pipe, unlike
 * an env var, is not inherited by every child process or visible in process listings.
 */
export const readDesktopBootstrap = Effect.fn("bootstrap.read")(function* (fd: number) {
  const line = yield* readFirstLine(fd).pipe(
    Effect.timeoutOrElse({
      duration: READ_TIMEOUT,
      orElse: () => Effect.fail(new BootstrapReadError({ fd, cause: "No message arrived." })),
    }),
  );
  return yield* decodeBootstrap(line).pipe(
    Effect.mapError((cause) => new BootstrapDecodeError({ fd, cause })),
  );
});

/**
 * The settings a server runs with. A launcher's message decides everything it carries, and its
 * absent web origin means the server's own: flags, env and a checkout's `.env` may name another
 * port, home or web origin, which would put a wrong origin in printed links.
 */
export const launchSettings = (
  launched: Option.Option<DesktopBackendBootstrap>,
  flags: {
    readonly homeDir: Option.Option<string>;
    readonly host: string;
    readonly port: number;
    readonly webOrigin: Option.Option<string>;
  },
) =>
  Option.match(launched, {
    onNone: () => ({
      mode: "web" as const,
      homeDir: flags.homeDir,
      host: flags.host,
      port: flags.port,
      webOrigin: flags.webOrigin,
    }),
    onSome: (bootstrap) => ({
      mode: bootstrap.mode,
      homeDir: bootstrap.home === undefined ? flags.homeDir : Option.some(bootstrap.home),
      host: bootstrap.host,
      port: bootstrap.port,
      webOrigin: Option.fromUndefinedOr(bootstrap.webOrigin),
    }),
  });

class ReadySignalError extends Schema.TaggedError<ReadySignalError>()("ReadySignalError", {
  fd: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Could not tell the launcher on fd ${this.fd} that the server is ready.`;
  }
}

const encodeReadySignal = Schema.encodeEffect(Schema.fromJsonString(ServerReady));

/**
 * Tells the launcher that started this server the origin it serves, as one JSON line on an
 * inherited pipe, then closes the pipe. Only that launcher holds the other end, so unlike an HTTP
 * answer on the port, the line cannot come from another process.
 */
export const announceReady = (fd: Option.Option<number>) => (origin: string) =>
  Option.isNone(fd)
    ? Effect.void
    : encodeReadySignal({ origin }).pipe(
        Effect.flatMap((line) =>
          Effect.try({
            try: () => {
              NodeFS.writeSync(fd.value, `${line}\n`);
              NodeFS.closeSync(fd.value);
            },
            catch: (cause) => new ReadySignalError({ fd: fd.value, cause }),
          }),
        ),
        Effect.catch((error) => Effect.logWarning(error.message, error)),
      );
