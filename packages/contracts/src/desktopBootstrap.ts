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
  /**
   * Where a browser opens the app for this server, for the links the server prints, such as
   * dev:desktop's Vite. Absent means the server's own origin, which serves the built client.
   */
  webOrigin: Schema.optionalKey(Schema.String),
  /**
   * Admin bootstrap credential for this run. With `bootstrapSecret`, a token derived from it for
   * the run's start window; without one, the server accepts this token itself for a day.
   */
  bootstrapToken: Schema.String,
  /**
   * Fresh per run, never persisted: 32 random bytes as hex. The server accepts tokens derived
   * from it for the current time window (`@toolspell/shared/desktopBootstrapToken`), so the app
   * can sign in again while the run lasts.
   */
  bootstrapSecret: Schema.optionalKey(Schema.String.check(Schema.isMinLength(64))),
  /** Where the server writes `ServerReady` once it serves requests. */
  readyFd: InheritedFd,
  /** The launcher holds stdin open; the server exits when it closes. */
  exitWithStdin: Schema.Boolean,
});
export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

/** The server's one line on the ready fd: the origin it serves. */
export const ServerReady = Schema.Struct({ origin: Schema.String });
export type ServerReady = typeof ServerReady.Type;
