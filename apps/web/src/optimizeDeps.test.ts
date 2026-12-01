// @effect-diagnostics nodeBuiltinImport:off - reads source files and the Vite config on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
const browserReachable = [
  "apps/web/src",
  "apps/web/test",
  "packages/client-runtime/src",
  "packages/contracts/src",
];

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(NodePath.join(repoRoot, dir), { recursive: true })
    .map(String)
    .filter((file) => /\.tsx?$/.test(file) && !/(^|\/)[^/]*\.test\.ts$/.test(file))
    .filter((file) => !file.endsWith(".gen.ts"))
    .map((file) => NodePath.join(repoRoot, dir, file));

const IMPORT =
  /(?:import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)"|import\("([^"]+)"\)|import\s+"([^"]+)"/g;
const needsPrebundle = (specifier: string) =>
  !/^[.~]|^node:|^@toolspell\//.test(specifier) && specifier !== "vite-plus/test";

const sharedSource = NodePath.join(repoRoot, "packages/shared/src");

// `@toolspell/shared` holds Node-only modules too, so only the subpaths browser code imports count,
// with the modules they import in turn.
const sharedModule = (specifier: string, importer: string) => {
  const subpath = /^@toolspell\/shared\/(.+)$/.exec(specifier)?.[1];
  if (subpath !== undefined) return NodePath.join(sharedSource, `${subpath}.ts`);
  return importer.startsWith(sharedSource) && specifier.startsWith(".")
    ? NodePath.resolve(NodePath.dirname(importer), specifier)
    : undefined;
};

const importedPackages = () => {
  const found = new Set<string>();
  const files = browserReachable.flatMap(sourceFiles);
  const seen = new Set(files);
  for (const file of files) {
    const source = NodeFS.readFileSync(file, "utf8");
    for (const [, typeOnly, from, dynamic, bare] of source.matchAll(IMPORT)) {
      const specifier = from ?? dynamic ?? bare;
      if (typeOnly !== undefined || specifier === undefined) continue;
      if (needsPrebundle(specifier)) found.add(specifier);
      const shared = sharedModule(specifier, file);
      if (shared !== undefined && !seen.has(shared)) {
        seen.add(shared);
        files.push(shared);
      }
    }
  }
  return [...found].sort();
};

const prebundled = () => {
  const config = NodeFS.readFileSync(NodePath.join(repoRoot, "apps/web/vite.config.ts"), "utf8");
  const block = /optimizeDeps:\s*\{\s*include:\s*\[([\s\S]*?)\]/.exec(config)?.[1] ?? "";
  return new Set([...block.matchAll(/"([^"]+)"/g)].map(([, name]) => name));
};

// A package Vite first meets mid-run reloads the browser test page, which can fail the run or
// load React twice, and only with a cold cache (as in CI). Listing it up front avoids both.
it("pre-bundles every package browser tests can import", () => {
  const listed = prebundled();
  expect(importedPackages().filter((name) => !listed.has(name))).toEqual([]);
});
