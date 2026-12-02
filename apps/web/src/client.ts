import { isProtocolDefect, isTransportError } from "@toolspell/client-runtime/errors/transport";
import { makeToolspellAtoms } from "@toolspell/client-runtime/state/atoms";
import { makeDevicePreferences } from "@toolspell/client-runtime/state/preferences";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { atomRuntime } from "./lib/runtime.ts";
import { randomUUID } from "./lib/randomUUID.ts";
import { THEME_IDS } from "./theme.ts";

export const atoms = makeToolspellAtoms(atomRuntime);

export const preferences = makeDevicePreferences({ runtime: atomRuntime, themeIds: THEME_IDS });

/** Set when a pairing link failed, so the pairing screen can say why. */
export const pairingErrorAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("toolspell:pairing-error"),
);

/**
 * Drops the pairing error once the browser is paired, however it got there, so it cannot come
 * back after a later sign-out. Runs outside React, like the other app services.
 */
export const startPairingErrorReset = (registry: AtomRegistry.AtomRegistry): (() => void) =>
  registry.subscribe(atoms.accessAtom, (access) => {
    if (access.status === "paired") registry.set(pairingErrorAtom, null);
  });

export const newId = (): string => randomUUID();

/**
 * Turns a rejected call into text for the user. Tagged server errors carry a message; a
 * transport error's text names sockets and URLs, so it reads as a lost connection instead.
 */
export const errorMessage = (error: unknown): string => {
  if (isProtocolDefect(error)) {
    return "The server sent data this app does not understand. Reload the page to update it.";
  }
  if (isTransportError(error)) return "Lost the connection to the Toolspell server.";
  return typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : "Something went wrong.";
};
