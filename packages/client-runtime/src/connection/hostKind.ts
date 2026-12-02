// Adapted from T3 Code (MIT): packages/shared/src/hostClassification.ts and
// packages/client-runtime/src/connection/routes.ts (directAddressKind).

const normalizeHostname = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/u, "");

const parseIpv4Address = (host: string): ReadonlyArray<number> | null => {
  const parts = host.split(".").map(Number);
  return parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : null;
};

// `URL` writes an IPv4-mapped IPv6 address in hex (`::ffff:c0a8:114`), so both forms parse.
const parseIpv4MappedIpv6Address = (host: string): ReadonlyArray<number> | null => {
  if (!host.startsWith("::ffff:")) return null;
  const suffix = host.slice("::ffff:".length);
  const dotted = parseIpv4Address(suffix);
  if (dotted) return dotted;
  const hextets = suffix.split(":");
  if (hextets.length !== 2 || hextets.some((part) => !/^[\da-f]{1,4}$/u.test(part))) return null;
  const high = Number.parseInt(hextets[0]!, 16);
  const low = Number.parseInt(hextets[1]!, 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff];
};

const isPrivateIpv4Address = ([a, b]: ReadonlyArray<number>) =>
  a === 0 ||
  a === 10 ||
  a === 127 ||
  (a === 172 && b! >= 16 && b! <= 31) ||
  (a === 192 && b === 168) ||
  (a === 169 && b === 254) ||
  (a === 198 && b! >= 18 && b! <= 19);

const isLoopbackHost = (host: string) =>
  host === "localhost" || host === "::1" || parseIpv4Address(host)?.[0] === 127;

const isPrivateNetworkHost = (host: string) => {
  if (
    host === "::" ||
    isLoopbackHost(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "home.arpa" ||
    host.endsWith(".home.arpa") ||
    (!host.includes(".") && !host.includes(":"))
  ) {
    return true;
  }
  const ipv4 = parseIpv4MappedIpv6Address(host) ?? parseIpv4Address(host);
  if (ipv4 !== null) return isPrivateIpv4Address(ipv4);
  const firstToken = host.split(":", 1)[0] ?? "";
  if (!host.includes(":") || !/^[\da-f]{1,4}$/u.test(firstToken)) return false;
  const firstHextet = Number.parseInt(firstToken, 16);
  // Unique local (fc00::/7) and link-local (fe80::/10) addresses.
  return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
};

// A tailnet or carrier-grade NAT address may route through a relay, which is as slow as the internet.
const isTailnetOrSharedAddressHost = (host: string) => {
  const ipv4 = parseIpv4Address(host);
  return (
    host.endsWith(".ts.net") ||
    host.startsWith("fd7a:115c:a1e0:") ||
    (ipv4 !== null && ipv4[0] === 100 && ipv4[1]! >= 64 && ipv4[1]! <= 127)
  );
};

/**
 * Whether a server at this base URL is on this machine or the local network, where a live socket
 * answers within a few seconds or is not there. Anything farther can spike past that while alive.
 */
export const answersQuickly = (httpBaseUrl: string) => {
  const host = URL.canParse(httpBaseUrl) ? normalizeHostname(new URL(httpBaseUrl).hostname) : "";
  return host !== "" && !isTailnetOrSharedAddressHost(host) && isPrivateNetworkHost(host);
};
