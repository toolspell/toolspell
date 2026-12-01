// Adapted from T3 Code (MIT): packages/contracts/src/desktopBootstrap.ts.
import * as Schema from "effect/Schema";

const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));
/** 0 to 2 are stdio. */
const InheritedFd = Schema.Int.check(Schema.isGreaterThanOrEqualTo(3));

/**
 * What a launcher such as the desktop app tells the server it starts, as one JSON line on the fd
 * named by `--bootstrap-fd`. The desktop app and its server ship together, so it needs no
 * compatibility with older servers.
 */
export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  port: Port,
  host: Schema.String,
  /** Absent leaves the server's own default home. */
  home: Schema.optionalKey(Schema.String),
  /** One-time admin pairing token for this run. */
  bootstrapToken: Schema.String,
  /** Where the server writes `ServerReady` once it serves requests. */
  readyFd: InheritedFd,
  /** The launcher holds stdin open; the server exits when it closes. */
  exitWithStdin: Schema.Boolean,
});
export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

/** The server's one line on the ready fd: the origin it serves. */
export const ServerReady = Schema.Struct({ origin: Schema.String });
export type ServerReady = typeof ServerReady.Type;
