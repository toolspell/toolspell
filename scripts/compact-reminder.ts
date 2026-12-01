// SessionStart hook for Claude Code (.claude/settings.json, matcher `compact`). After a compaction it
// tells the session to re-read the plan files that `.plans/active` lists, one path per line. Without
// that file, or when no listed path exists, it prints nothing. Convention: the orchestrate-work skill.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const compactReminder = (projectDir: string): string | undefined => {
  const listFile = NodePath.join(projectDir, ".plans", "active");
  if (!NodeFS.existsSync(listFile)) return undefined;
  const paths = NodeFS.readFileSync(listFile, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => NodePath.resolve(projectDir, line))
    .filter((path) => NodeFS.existsSync(path));
  if (paths.length === 0) return undefined;
  return [
    "Your context was just compacted. Before your next action, read these plan files again:",
    ...paths.map((path) => `- ${path}`),
  ].join("\n");
};

if (import.meta.main) {
  // The hook input's `cwd` follows a session into another worktree; CLAUDE_PROJECT_DIR does not.
  let inputCwd: string | undefined;
  try {
    inputCwd = JSON.parse(NodeFS.readFileSync(0, "utf8")).cwd;
  } catch {}
  const dirs = [inputCwd, process.env.CLAUDE_PROJECT_DIR ?? process.cwd()];
  const reminder = dirs
    .filter((dir): dir is string => typeof dir === "string")
    .map(compactReminder)
    .find((text) => text !== undefined);
  if (reminder !== undefined) process.stdout.write(`${reminder}\n`);
}
