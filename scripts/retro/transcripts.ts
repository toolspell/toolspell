// Reads Claude Code transcripts (`~/.claude/projects/<folder>/*.jsonl`) for the retro-funnel skill.
// Transcripts are personal: nothing here sends them anywhere, and callers write only under `.plans/`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface Block {
  readonly type?: string;
  readonly text?: string;
  readonly id?: string;
  readonly name?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly tool_use_id?: string;
}

export interface Usage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
}

export interface TranscriptLine {
  readonly type?: string;
  readonly timestamp?: string;
  readonly isSidechain?: boolean;
  readonly customTitle?: string;
  readonly uuid?: string;
  readonly message?: {
    readonly id?: string;
    readonly model?: string;
    readonly usage?: Usage;
    readonly content?: string | ReadonlyArray<Block>;
  };
}

export interface DateRange {
  readonly from: Date;
  readonly to: Date;
}

const projectsRoot = () => NodePath.join(NodeOS.homedir(), ".claude", "projects");

/** How Claude Code names the transcript folder of a working directory. */
const folderName = (cwd: string) => cwd.replaceAll(/[^A-Za-z0-9]/g, "-");

const EXCLUDED_PREFIX_MATCH = /eval|probe|guardtest|setup-/;

/**
 * Each entry is a checkout path, or a path ending in `*` that matches every transcript folder
 * whose name starts with that path's folder name (sibling worktrees, for example).
 */
export const resolveFolders = (
  entries: ReadonlyArray<string>,
  root = projectsRoot(),
): ReadonlyArray<string> => {
  const names = NodeFS.existsSync(root) ? NodeFS.readdirSync(root) : [];
  const folders = entries.flatMap((entry) => {
    if (!entry.endsWith("*")) return [NodePath.join(root, folderName(NodePath.resolve(entry)))];
    const base = entry.slice(0, -1);
    const prefix = folderName(NodePath.resolve(base)) + (base.endsWith("/") ? "-" : "");
    return names
      .filter(
        (name) => name.startsWith(prefix) && !EXCLUDED_PREFIX_MATCH.test(name.slice(prefix.length)),
      )
      .map((name) => NodePath.join(root, name));
  });
  return [...new Set(folders)].filter((folder) => NodeFS.existsSync(folder));
};

/** Session files directly in each folder. */
export const sessionFiles = (folders: ReadonlyArray<string>): ReadonlyArray<string> =>
  folders.flatMap((folder) =>
    NodeFS.readdirSync(folder)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => NodePath.join(folder, name)),
  );

/** Subagent transcripts of every session in each folder. */
export const subagentFiles = (folders: ReadonlyArray<string>): ReadonlyArray<string> =>
  folders.flatMap((folder) =>
    NodeFS.readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const dir = NodePath.join(folder, entry.name, "subagents");
        return NodeFS.existsSync(dir)
          ? NodeFS.readdirSync(dir)
              .filter((name) => name.endsWith(".jsonl"))
              .map((name) => NodePath.join(dir, name))
          : [];
      }),
  );

export const readLines = (file: string): ReadonlyArray<TranscriptLine> =>
  NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      if (line.trim() === "") return [];
      try {
        return [JSON.parse(line) as TranscriptLine];
      } catch {
        return [];
      }
    });

/** `YYYY-MM-DD` bounds, both inclusive, in local time. Either may be omitted. */
export const parseRange = (from: string | undefined, to: string | undefined): DateRange => {
  const day = (text: string, end: boolean) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`Date must be YYYY-MM-DD: ${text}`);
    const [y = 0, m = 1, d = 1] = text.split("-").map(Number);
    const start = new Date(2000, m - 1, d);
    start.setFullYear(y);
    if (start.getFullYear() !== y || start.getMonth() !== m - 1 || start.getDate() !== d) {
      throw new Error(`Not a calendar date: ${text}`);
    }
    return end ? new Date(y, m - 1, d + 1) : start;
  };
  const range = {
    from: from === undefined ? new Date(0) : day(from, false),
    to: to === undefined ? new Date(8.64e15) : day(to, true),
  };
  if (range.from >= range.to) throw new Error(`--from ${from} is after --to ${to}`);
  return range;
};

export const inRange = (timestamp: string, range: DateRange) => {
  const time = new Date(timestamp).getTime();
  return time >= range.from.getTime() && time < range.to.getTime();
};

const two = (n: number) => String(n).padStart(2, "0");
/** German short form, local time: `31.12. 23:15`. */
export const localStamp = (timestamp: string) => {
  const d = new Date(timestamp);
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}. ${two(d.getHours())}:${two(d.getMinutes())}`;
};
