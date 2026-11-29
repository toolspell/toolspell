// Replaces em dashes in markdown where a fixed rule reads right, and lists the rest for a rewrite.
// Models that read em dashes start writing them, so third-party skills get the same treatment.
// Also reapplies skill description overlays, which a third-party skill's update overwrites.
// `vp run fix:agent-docs`; safe to rerun, for example after a skill update.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { readOverlay, readSkills, setDescription } from "./lib/skills.ts";

const root = NodePath.dirname(import.meta.dirname);

export const markdownFiles = (): ReadonlyArray<string> =>
  NodeChildProcess.execFileSync(
    "git",
    // -z keeps non-ASCII paths raw instead of quoted.
    // Committed dependency sources follow their own upstream's rules.
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "*.md", ":(exclude).repos"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file !== "" && NodeFS.existsSync(NodePath.join(root, file)));

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // An empty table cell.
  [/(?<=\|\s*)—(?=\s*\|)/g, "-"],
  // A list item naming a code or bold term, then describing it.
  [/^(\s*(?:[-*]|\d+\.) +(?:`[^`\n]+`|\*\*[^*\n]+\*\*)) — /gm, "$1: "],
];

export const fixEmDashes = (text: string): string =>
  RULES.reduce((fixed, [pattern, replacement]) => fixed.replace(pattern, replacement), text);

if (import.meta.main) {
  for (const skill of readSkills()) {
    const overlay = readOverlay(skill.id);
    if (overlay === undefined || skill.listed.description === overlay) continue;
    const path = NodePath.join(root, skill.file);
    NodeFS.writeFileSync(path, setDescription(NodeFS.readFileSync(path, "utf8"), overlay));
  }
  const leftovers = markdownFiles().flatMap((file) => {
    const path = NodePath.join(root, file);
    const text = NodeFS.readFileSync(path, "utf8");
    const fixed = fixEmDashes(text);
    if (fixed !== text) NodeFS.writeFileSync(path, fixed);
    return fixed
      .split("\n")
      .flatMap((line, index) =>
        line.includes("—") ? [`${file}:${index + 1}: ${line.trim()}`] : [],
      );
  });
  if (leftovers.length > 0) {
    process.stderr.write(
      `${leftovers.join("\n")}\n\n` +
        "These em dashes need a rewrite by hand: a colon, comma, parentheses, or a new sentence.\n" +
        "Read each line in context, not just this list, and review the fixer's own changes in the diff.\n",
    );
    process.exitCode = 1;
  }
}
