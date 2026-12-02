import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/** Set when a pairing link failed, so the pairing screen can say why. */
export const pairingErrorAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("toolspell:pairing-error"),
);

/**
 * Drops the pairing error once the browser is paired, however it got there, so it cannot come
 * back after a later sign-out. Runs outside React, like the other app services.
 */
export const startPairingErrorReset = (
  registry: AtomRegistry.AtomRegistry,
  access: Atom.Atom<{ readonly status: string }>,
): (() => void) =>
  registry.subscribe(
    access,
    ({ status }) => {
      if (status === "paired") registry.set(pairingErrorAtom, null);
    },
    // The browser may already be paired when this starts, and then no change follows.
    { immediate: true },
  );
