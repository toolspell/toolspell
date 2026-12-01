// Adapted from T3 Code (MIT): apps/web/src/components/settings/pairingUrls.ts.
import { desktopBridge } from "~/env";

/**
 * Where another device opens a pairing link: the origin that served a browser's page. The desktop
 * app's page origin opens nowhere else, so it names where browsers open its server.
 */
export const pairingLinkBase = (): string => {
  const bridge = desktopBridge();
  if (bridge === undefined) return window.location.origin;
  const backend = bridge.getLocalBackend();
  if (backend === null) {
    throw new Error("The Toolspell server is restarting. Try again in a moment.");
  }
  return backend.webBaseUrl ?? backend.httpBaseUrl;
};

export const pairingLinkUrl = (base: string, token: string): string => {
  const url = new URL("/pair", base);
  url.hash = new URLSearchParams({ token }).toString();
  return url.toString();
};
