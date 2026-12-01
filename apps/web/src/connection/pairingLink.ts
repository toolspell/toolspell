// Adapted from T3 Code (MIT): apps/web/src/components/settings/pairingUrls.ts.
import { createRuntimeCommand } from "@toolspell/client-runtime/state/command";
import { STANDARD_AUTH_SCOPES } from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { atoms } from "~/client";
import { atomRuntime } from "~/lib/runtime";

/** Where another device opens a pairing link: the origin that served this page. */
const pairingLinkUrl = (token: string): string => {
  const url = new URL("/pair", window.location.origin);
  url.hash = new URLSearchParams({ token }).toString();
  return url.toString();
};

/**
 * A one-time link that pairs another device with standard scopes. It runs on the app's runtime, so
 * its span is the client tracer's and the server receives the whole trace.
 */
export const createPairingLink = createRuntimeCommand(atomRuntime, {
  label: "Toolspell.createPairingLink",
  execute: Effect.fn("Toolspell.createPairingLink")(function* (
    _: void,
    registry: AtomRegistry.AtomRegistry,
  ) {
    const grant = yield* atoms.createPairingGrant.run(registry, STANDARD_AUTH_SCOPES);
    return { url: pairingLinkUrl(grant.token), expiresAt: grant.expiresAt };
  }),
});
