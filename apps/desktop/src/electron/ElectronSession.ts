// The default session's permission handlers, request filter, and fetch. T3 Code has no such
// service; it follows the shape of the other Electron services adapted from it.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";

export class ElectronSessionFetchError extends Schema.TaggedError<ElectronSessionFetchError>()(
  "ElectronSessionFetchError",
  {
    origin: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `${this.origin} did not answer.`;
  }
}

export class ElectronSession extends Context.Service<
  ElectronSession,
  {
    /** Denies every permission request and check until the scope closes. */
    readonly denyAllPermissions: Effect.Effect<void, never, Scope.Scope>;
    /** Cancels requests to `urls` while `shouldCancel` says so, until the scope closes. */
    readonly cancelRequestsWhile: (
      urls: ReadonlyArray<string>,
      shouldCancel: () => boolean,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** A request with the session's cookies, as the window would send it. */
    readonly fetch: (
      url: string,
      init: RequestInit,
    ) => Effect.Effect<Response, ElectronSessionFetchError>;
  }
>()("@toolspell/desktop/electron/ElectronSession") {}

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "an invalid URL";
  }
};

const make = ElectronSession.of({
  denyAllPermissions: Effect.acquireRelease(
    Effect.sync(() => {
      const session = Electron.session.defaultSession;
      session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      session.setPermissionCheckHandler(() => false);
    }),
    () =>
      Effect.sync(() => {
        const session = Electron.session.defaultSession;
        session.setPermissionRequestHandler(null);
        session.setPermissionCheckHandler(null);
      }),
  ),
  cancelRequestsWhile: Effect.fn("ElectronSession.cancelRequestsWhile")(
    function (urls, shouldCancel) {
      return Effect.acquireRelease(
        Effect.sync(() => {
          Electron.session.defaultSession.webRequest.onBeforeRequest(
            { urls: [...urls] },
            (_details, done) => done({ cancel: shouldCancel() }),
          );
        }),
        () =>
          Effect.sync(() => {
            Electron.session.defaultSession.webRequest.onBeforeRequest(null);
          }),
      );
    },
  ),
  fetch: Effect.fn("ElectronSession.fetch")(function (url, init) {
    return Effect.tryPromise({
      try: () => Electron.net.fetch(url, init),
      catch: (cause) => new ElectronSessionFetchError({ origin: originOf(url), cause }),
    });
  }),
});

export const layer = Layer.succeed(ElectronSession, make);
