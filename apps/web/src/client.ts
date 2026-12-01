import { isProtocolDefect, isTransportError } from "@toolspell/client-runtime/errors/transport";
import { makeToolspellAtoms } from "@toolspell/client-runtime/state/atoms";
import { makeDevicePreferences } from "@toolspell/client-runtime/state/preferences";
import * as Atom from "effect/reactivity/Atom";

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
