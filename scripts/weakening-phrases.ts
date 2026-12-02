// Lists phrases in plans, scout briefs and builder reports that often hide a weakening against
// T3 Code: `vp run report:weakenings <file or folder>...`. It uses no model and only reports; the
// orchestrate-work skill runs it before the orchestrator reports to the maintainer.
// Keep the list narrow: common words such as "stays" or "left out" only add false alarms.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// `\s+` between words: wrapped Markdown puts a line break inside a phrase.
const PHRASES: ReadonlyArray<RegExp> = [
  /\bkeep(?:s|ing)?\s+(?:the\s+)?(?:behaviou?r|api|semantics)\s+(?:identical|unchanged|the\s+same)\b/gi,
  /\bkeep(?:s|ing)?\s+(?:today['’]s|the\s+current|the\s+existing)\s+behaviou?r\b/gi,
  /\bas\s+before\b/gi,
  /\bno\s+(?:current\s+|known\s+)?(?:consumers?|callers?)\b/gi,
  /\bnot\s+(?:yet\s+)?adopt(?:ed|ing)?\b/gi,
];

const TEXT_FILE = /\.(?:md|txt)$/i;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);

export interface Hit {
  readonly file: string;
  readonly line: number;
  readonly phrase: string;
  readonly text: string;
}

export const findHits = (file: string, content: string): ReadonlyArray<Hit> => {
  const lines = content.split("\n");
  return PHRASES.flatMap((pattern) =>
    [...content.matchAll(pattern)].map((match) => {
      const line = content.slice(0, match.index).split("\n").length;
      return {
        file,
        line,
        phrase: match[0].replace(/\s+/g, " "),
        text: (lines[line - 1] ?? "").trim(),
      };
    }),
  ).toSorted((a, b) => a.line - b.line);
};

export const collectFiles = (path: string): ReadonlyArray<string> => {
  const stat = NodeFS.statSync(path);
  if (stat.isFile()) return [path];
  return NodeFS.readdirSync(path, { withFileTypes: true })
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const child = NodePath.join(path, entry.name);
      if (entry.isDirectory())
        return SKIPPED_DIRECTORIES.has(entry.name) ? [] : collectFiles(child);
      return entry.isFile() && TEXT_FILE.test(entry.name) ? [child] : [];
    });
};

export const formatBlock = (hits: ReadonlyArray<Hit>) =>
  hits.length === 0
    ? "Possible weakenings: none found."
    : [
        `Possible weakenings: ${hits.length} hit${hits.length === 1 ? "" : "s"}. Each is a candidate: check it against T3 Code; a confirmed weakening needs the maintainer's OK.`,
        ...hits.map((hit) => `${hit.file}:${hit.line}: "${hit.phrase}": ${hit.text}`),
      ].join("\n");

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (paths.length === 0) {
    console.error("Usage: vp run report:weakenings <file or folder>...");
    process.exitCode = 1;
  } else {
    try {
      const existing = paths.filter((path) => {
        const found = NodeFS.existsSync(path);
        if (!found) console.error(`Skipped, no such path: ${path}`);
        return found;
      });
      const hits = existing
        .flatMap(collectFiles)
        .flatMap((file) => findHits(file, NodeFS.readFileSync(file, "utf8")));
      console.log(formatBlock(hits));
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  }
}
