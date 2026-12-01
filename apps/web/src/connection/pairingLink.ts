// Adapted from T3 Code (MIT): apps/web/src/components/settings/pairingUrls.ts.

/** Where another device opens a pairing link: the origin that served this page. */
export const pairingLinkUrl = (token: string): string => {
  const url = new URL("/pair", window.location.origin);
  url.hash = new URLSearchParams({ token }).toString();
  return url.toString();
};
