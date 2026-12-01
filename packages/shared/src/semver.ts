// Adapted from T3 Code (MIT): packages/shared/src/semver.ts.

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: ReadonlyArray<string>;
}

const NUMBER_SEGMENT = /^\d+$/;

const nonEmptySegments = (value: string) =>
  value
    .split(".")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

/** `1.2` reads as `1.2.0`; build metadata (`+…`) is dropped. */
const normalizeSemverVersion = (version: string) => {
  const [withoutBuild = ""] = version.trim().split("+", 1);
  const [main = "", ...prereleaseParts] = withoutBuild.split("-");
  const prerelease = prereleaseParts.join("-");
  const segments = nonEmptySegments(main);
  while (segments.length > 0 && segments.length < 3) segments.push("0");
  return prerelease ? `${segments.join(".")}-${prerelease}` : segments.join(".");
};

export const parseSemver = (value: string): ParsedSemver | null => {
  const normalized = normalizeSemverVersion(value).replace(/^v/, "");
  const [main = "", ...prereleaseParts] = normalized.split("-");
  const segments = main.split(".");
  if (segments.length !== 3 || !segments.every((segment) => NUMBER_SEGMENT.test(segment))) {
    return null;
  }
  const [major, minor, patch] = segments.map((segment) => Number.parseInt(segment, 10));
  return {
    major: major!,
    minor: minor!,
    patch: patch!,
    prerelease: nonEmptySegments(prereleaseParts.join("-")),
  };
};

const comparePrereleaseIdentifier = (left: string, right: string) => {
  const leftNumeric = NUMBER_SEGMENT.test(left);
  const rightNumeric = NUMBER_SEGMENT.test(right);
  if (leftNumeric && rightNumeric) {
    const difference = BigInt(left) - BigInt(right);
    return difference === 0n ? 0 : difference < 0n ? -1 : 1;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
};

/** Negative when `left` is older, by semver precedence; unparsable versions compare as text. */
export const compareSemverVersions = (left: string, right: string): number => {
  const parsedLeft = parseSemver(left);
  const parsedRight = parseSemver(right);
  if (!parsedLeft || !parsedRight) return left.localeCompare(right);
  for (const key of ["major", "minor", "patch"] as const) {
    if (parsedLeft[key] !== parsedRight[key]) return parsedLeft[key] - parsedRight[key];
  }
  // A release sorts after its prereleases.
  if (parsedLeft.prerelease.length === 0) return parsedRight.prerelease.length === 0 ? 0 : 1;
  if (parsedRight.prerelease.length === 0) return -1;
  const length = Math.max(parsedLeft.prerelease.length, parsedRight.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = parsedLeft.prerelease[index];
    const rightIdentifier = parsedRight.prerelease[index];
    if (leftIdentifier === undefined) return -1;
    if (rightIdentifier === undefined) return 1;
    const comparison = comparePrereleaseIdentifier(leftIdentifier, rightIdentifier);
    if (comparison !== 0) return comparison;
  }
  return 0;
};
