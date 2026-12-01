// The default session's permission handlers and request filters. T3 Code has no such service; it
// follows the shape of the other Electron services adapted from it.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";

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
    /**
     * Replaces the headers of requests to `urls` with what `rewrite` returns, until the scope
     * closes; undefined sends them as they are.
     */
    readonly rewriteRequestHeaders: (
      urls: ReadonlyArray<string>,
      rewrite: (
        details: Electron.OnBeforeSendHeadersListenerDetails,
      ) => Record<string, string> | undefined,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@toolspell/desktop/electron/ElectronSession") {}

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
  rewriteRequestHeaders: Effect.fn("ElectronSession.rewriteRequestHeaders")(
    function (urls, rewrite) {
      return Effect.acquireRelease(
        Effect.sync(() => {
          Electron.session.defaultSession.webRequest.onBeforeSendHeaders(
            { urls: [...urls] },
            (details, done) => {
              const requestHeaders = rewrite(details);
              done(requestHeaders === undefined ? {} : { requestHeaders });
            },
          );
        }),
        () =>
          Effect.sync(() => {
            Electron.session.defaultSession.webRequest.onBeforeSendHeaders(null);
          }),
      );
    },
  ),
});

export const layer = Layer.succeed(ElectronSession, make);
