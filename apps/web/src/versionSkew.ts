// Adapted from T3 Code (MIT): apps/web/src/versionSkew.ts.
import { compareSemverVersions, parseSemver } from "@toolspell/shared/semver";

import { APP_VERSION } from "./branding.ts";

export interface VersionMismatch {
  readonly clientVersion: string;
  readonly serverVersion: string;
}

const normalizeVersion = (version: string | null | undefined) => {
  const trimmed = version?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
};

const versionCore = (version: string) => version.replace(/[-+].*$/, "");

/**
 * A server older than this client, which may lack what the client offers. The protocol version
 * already refuses a server the client cannot talk to; this notice only advises an update. A newer
 * server serves its own matching client, so it is no mismatch.
 */
export function resolveVersionMismatch(
  serverVersion: string | null | undefined,
  clientVersion: string = APP_VERSION,
): VersionMismatch | null {
  const client = normalizeVersion(clientVersion);
  const server = normalizeVersion(serverVersion);
  if (client === null || server === null) return null;
  const clientCore = versionCore(client);
  const serverCore = versionCore(server);
  const nightlies =
    parseSemver(client)?.prerelease[0] === "nightly" &&
    parseSemver(server)?.prerelease[0] === "nightly";
  const serverIsBehind =
    parseSemver(clientCore) && parseSemver(serverCore)
      ? compareSemverVersions(nightlies ? server : serverCore, nightlies ? client : clientCore) < 0
      : server !== client;
  return serverIsBehind ? { clientVersion: client, serverVersion: server } : null;
}

/** Dismissing hides the notice for this pair of versions only. */
export const versionMismatchDismissalKey = (environmentId: string, mismatch: VersionMismatch) =>
  `${environmentId}:${mismatch.clientVersion}:${mismatch.serverVersion}`;
