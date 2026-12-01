// The desktop app's own server, reached at the address and with the token its bridge hands out.
// Adapted from T3 Code (MIT): apps/web/src/environments/primary/target.ts.
import {
  BearerCredential,
  BearerTokenUnavailableError,
  makeBearerTokenProvider,
} from "@toolspell/client-runtime/authorization/credential";
import type { EnvironmentTarget } from "@toolspell/client-runtime/environment/endpoint";
import type { DesktopBridge } from "@toolspell/contracts/desktop";
import * as Effect from "effect/Effect";

/**
 * The bridge has no address until the server is ready. The main process hands out the token only
 * once it is, so asking for it waits for the server, however long its start takes. A failed
 * sign-in fails the target, and the loader tries again.
 */
export const desktopPrimaryTarget = (
  bridge: DesktopBridge,
): Effect.Effect<EnvironmentTarget, BearerTokenUnavailableError> => {
  // The main process trades the launch's credential for one session and keeps its token.
  const provider = makeBearerTokenProvider((refused) => bridge.getBearerToken(refused));
  const credential = new BearerCredential({ provider });
  // Straight from the bridge: the provider's cached token would not wait for the next run.
  const awaitReady = Effect.tryPromise({
    try: () => bridge.getBearerToken(),
    catch: (cause) => new BearerTokenUnavailableError({ cause }),
  });
  const target: Effect.Effect<EnvironmentTarget, BearerTokenUnavailableError> = Effect.suspend(
    () => {
      const backend = bridge.getLocalBackend();
      return backend === null
        ? awaitReady.pipe(Effect.andThen(target))
        : Effect.succeed({
            httpBaseUrl: backend.httpBaseUrl,
            wsBaseUrl: backend.wsBaseUrl,
            credential,
          });
    },
  );
  return target;
};
