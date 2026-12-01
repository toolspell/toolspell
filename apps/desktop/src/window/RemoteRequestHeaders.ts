// Adapted from T3 Code (MIT): apps/desktop/src/window/RemoteRequestHeaders.ts.
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

// `*://` matches only http and https, so WebSocket schemes are listed separately.
export const REMOTE_REQUEST_URL_PATTERNS = ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"];

export interface MainWindowRequestHeaderPolicy {
  readonly desktopOrigin: string;
  readonly mainWebContentsId: number;
  readonly devServerOrigin: string | undefined;
  readonly isDevelopment: boolean;
}

export interface MainWindowRequestHeaderDetails {
  readonly url: string;
  readonly webContentsId?: number | undefined;
  readonly frame?: { readonly parent: unknown } | null | undefined;
  readonly requestHeaders: Record<string, string>;
}

const normalizeHostname = (hostname: string) =>
  hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");

const isLoopbackHostname = (hostname: string) =>
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  Result.match(NetAddress.ipFromString(hostname), {
    onSuccess: NetAddress.isLoopback,
    onFailure: () => false,
  });

const toHttpOrigin = (url: URL) => {
  if (url.protocol === "ws:") return `http://${url.host}`;
  if (url.protocol === "wss:") return `https://${url.host}`;
  return url.origin;
};

const isSubframe = (details: MainWindowRequestHeaderDetails) => {
  try {
    return details.frame != null && details.frame.parent !== null;
  } catch {
    return true;
  }
};

const hasExactDesktopOriginHeader = (
  requestHeaders: Record<string, string>,
  desktopOrigin: string,
) => {
  let matched = false;
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (name.toLowerCase() !== "origin") continue;
    if (value !== desktopOrigin) return false;
    matched = true;
  }
  return matched;
};

// Development servers on this machine may check the page's origin, as Vite's HMR socket does.
const shouldPreserveOriginHeader = (policy: MainWindowRequestHeaderPolicy, url: URL) => {
  if (!policy.isDevelopment) return false;
  if (policy.devServerOrigin !== undefined && toHttpOrigin(url) === policy.devServerOrigin) {
    return true;
  }
  return isLoopbackHostname(normalizeHostname(url.hostname));
};

/**
 * Strips the window's synthetic `Origin` (`toolspell://app`) and its `Sec-Fetch-*` headers from
 * the main window's requests, so the server and proxies in front of it treat the desktop app like
 * any other client that is not a browser page. Undefined leaves the headers as they are.
 */
export const stripDesktopOriginHeaders = (
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
): Record<string, string> | undefined => {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  if (isSubframe(details)) return undefined;
  if (!hasExactDesktopOriginHeader(details.requestHeaders, policy.desktopOrigin)) return undefined;
  if (!URL.canParse(details.url)) return undefined;
  if (shouldPreserveOriginHeader(policy, new URL(details.url))) return undefined;

  const nextHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "origin" || lowerName.startsWith("sec-fetch-")) continue;
    nextHeaders[name] = value;
  }
  return nextHeaders;
};
