// The maintainer message funnel of the retro-funnel skill: extract the maintainer's own messages from
// transcripts into chunks, then count the tags that subagents wrote for each chunk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { inRange, localStamp, readLines, type Block, type DateRange } from "./transcripts.ts";

const CATEGORIES = [
  "CORRECTION",
  "SCOPE_UP",
  "SCOPE_DOWN",
  "REFERENCE",
  "REF_CLONE_REJECTED",
  "REF_DEVIATION_REJECTED",
  "REPEAT",
  "FORGOT",
  "PROCESS",
  "COMMS",
  "VERIFY",
  "PRAISE",
  "OTHER",
] as const;

const CHUNK_CHARS = 95_000;
const MAX_MESSAGE_CHARS = 3_000;

// Text that is a harness or tool message, not something the maintainer typed.
const SKIP_PREFIXES = [
  "<system-reminder>",
  "This session is being continued",
  "<task-notification>",
  "<local-command",
  "[Request interrupted",
  "Delegated task node:",
  "[T3 Code: the agent in T3 thread",
  "[Image:",
  "Update on pull request",
  "<command-name>",
  "Caveat:",
  "[SYSTEM NOTIFICATION",
];

export interface Row {
  readonly ts: string;
  readonly title: string;
  readonly text: string;
  readonly before: string;
}

export interface Tag {
  readonly id: string;
  readonly cat: string;
  readonly quote?: string;
  readonly before?: string;
  readonly topic?: string;
}

const unescape = (text: string) => {
  try {
    return JSON.parse(`"${text}"`) as string;
  } catch {
    return text;
  }
};

/** Turns quoted-comment attachments into `ON "<quote>": <comment>` lines. */
const foldCitations = (text: string) => {
  const match = /<assistant_citations>([\s\S]*?)<\/assistant_citations>/.exec(text);
  if (match === null) return text;
  const pairs = [
    ...(match[1] ?? "").matchAll(
      /"text":\s*"((?:[^"\\]|\\.)*)"[\s\S]*?"comment":\s*"((?:[^"\\]|\\.)*)"/g,
    ),
  ].map(
    ([, quote = "", comment = ""]) =>
      `ON "${unescape(quote).slice(0, 160).trim()}": ${unescape(comment).trim()}`,
  );
  const before = text
    .slice(0, match.index)
    .replaceAll(/\[assistant-quote-\d+\]\s*/g, "")
    .trim();
  return `${before}\n${pairs.join("\n")}${text.slice(match.index + match[0].length)}`;
};

export const cleanMessage = (raw: string) => {
  const text = foldCitations(
    raw
      .replaceAll(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
      .replaceAll(/<t3_context[\s\S]*?<\/t3_context>/g, "")
      .replaceAll(/\[Attached image[^\]]*\]|\[Image:[^\]]*\]/g, "[image]"),
  ).trim();
  return text.length > MAX_MESSAGE_CHARS
    ? `${text.slice(0, 1600)} […cut ${text.length - 1600} chars]`
    : text;
};

const textOf = (content: string | ReadonlyArray<Block> | undefined) => {
  if (typeof content === "string") return content;
  if (content === undefined || content.some((block) => block.type === "tool_result")) return "";
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
};

const shorten = (text: string) => {
  const flat = text.replaceAll(/\s+/g, " ");
  return flat.length <= 640 ? flat : `${flat.slice(0, 300)} […] ${flat.slice(-320)}`;
};

/** The maintainer's messages in one session file, with the agent's last words before each. */
const extractRows = (file: string, range: DateRange, seen: Set<string>): Array<Row> => {
  let title: string | undefined;
  let lastAgent = "";
  const rows: Array<Row> = [];
  for (const line of readLines(file)) {
    if (line.type === "custom-title") title = line.customTitle;
    if (line.isSidechain === true) continue;
    const content = line.message?.content;
    if (line.type === "assistant" && Array.isArray(content)) {
      for (const block of content as ReadonlyArray<Block>) {
        if (block.type === "text" && (block.text ?? "").trim() !== "") lastAgent = block.text ?? "";
      }
    } else if (line.type === "user") {
      const raw = textOf(content);
      if (raw === "" || SKIP_PREFIXES.some((prefix) => raw.trimStart().startsWith(prefix)))
        continue;
      const text = cleanMessage(raw);
      const ts = line.timestamp ?? "";
      if (text.length < 2 || text === "[image]" || ts === "" || !inRange(ts, range)) continue;
      const key = NodeCrypto.createHash("md5")
        .update(ts.slice(0, 16) + text.slice(0, 200))
        .digest("hex");
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        ts,
        title: title ?? NodePath.basename(file).slice(0, 8),
        text,
        before: shorten(lastAgent.trim()),
      });
    }
  }
  return rows;
};

/** Blocks of at most about 95.000 characters, each message headed `### M0001 | 31.12. 23:15 | thread: <title>`. */
export const buildChunks = (rows: ReadonlyArray<Row>): ReadonlyArray<string> => {
  const sorted = rows.toSorted((a, b) => a.ts.localeCompare(b.ts));
  const chunks: Array<string> = [];
  let current = "";
  sorted.forEach((row, index) => {
    const block =
      `### M${String(index + 1).padStart(4, "0")} | ${localStamp(row.ts)} | thread: ${row.title}\n` +
      `AGENT JUST BEFORE: ${row.before === "" ? "(start of thread)" : row.before}\n` +
      `MAINTAINER: ${row.text}\n\n`;
    if (current !== "" && current.length + block.length > CHUNK_CHARS) {
      chunks.push(current);
      current = "";
    }
    current += block;
  });
  return current === "" ? chunks : [...chunks, current];
};

export const extract = (files: ReadonlyArray<string>, range: DateRange) => {
  const seen = new Set<string>();
  const perFile = files.map((file) => extractRows(file, range, seen));
  const rows = perFile.flat();
  return {
    rows,
    sessions: perFile.filter((found) => found.length > 0).length,
    chunks: buildChunks(rows),
  };
};

const HEADER = /^### (M\d+) \| (\d\d\.\d\d\.) \d\d:\d\d \| thread: (.*)$/gm;

/** Message id to its day, read back from the chunk files. */
export const messageDays = (chunkTexts: ReadonlyArray<string>) =>
  new Map(
    chunkTexts.flatMap((text) =>
      [...text.matchAll(HEADER)].map((m) => [m[1] ?? "", m[2] ?? ""] as const),
    ),
  );

export const parseTags = (jsonl: string): ReadonlyArray<Tag> =>
  jsonl.split("\n").flatMap((line) => {
    try {
      const tag = JSON.parse(line) as Partial<Tag>;
      return typeof tag.id === "string" && typeof tag.cat === "string" ? [tag as Tag] : [];
    } catch {
      return [];
    }
  });

const pct = (part: number, whole: number) =>
  whole === 0 ? "n/a" : `${Math.round((part / whole) * 100)} %`;

const countReport = (
  days: ReadonlyMap<string, string>,
  tagsByChunk: ReadonlyMap<string, ReadonlyArray<Tag>>,
  chunkNames: ReadonlyArray<string>,
) => {
  const allTags = [...tagsByChunk.values()].flat();
  const tags = allTags.filter((tag) => days.has(tag.id));
  const stray = allTags.length - tags.length;
  const tagged = new Set(tags.map((tag) => tag.id));
  const byCat = new Map<string, number>();
  for (const tag of tags) byCat.set(tag.cat, (byCat.get(tag.cat) ?? 0) + 1);
  const rank = (cat: string) => CATEGORIES.indexOf(cat as (typeof CATEGORIES)[number]);
  const rows = [...byCat].toSorted((a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0]));
  const missing = chunkNames.filter((name) => (tagsByChunk.get(name) ?? []).length === 0);
  const unknown = rows.filter(([cat]) => rank(cat) === -1).map(([cat]) => cat);
  return [
    `Messages: ${days.size}. Tagged messages: ${tagged.size} (${pct(tagged.size, days.size)}). Tags: ${tags.length}.`,
    ...(missing.length > 0
      ? [`WARNING: no tags for ${missing.join(", ")}; rerun those taggers.`]
      : []),
    ...(stray > 0 ? [`WARNING: ${stray} tags name unknown message ids and are not counted.`] : []),
    ...(unknown.length > 0
      ? [`WARNING: categories outside the brief: ${unknown.join(", ")}.`]
      : []),
    "",
    "| Category | Count | Share of messages |",
    "|---|---|---|",
    ...rows.map(([cat, n]) => `| ${cat} | ${n} | ${pct(n, days.size)} |`),
    "",
    "| Day | Messages | Tags |",
    "|---|---|---|",
    ...[...new Set(days.values())]
      .toSorted((a, b) => a.slice(3, 5).localeCompare(b.slice(3, 5)) || a.localeCompare(b))
      .map((day) => {
        const ids = new Set([...days].filter(([, d]) => d === day).map(([id]) => id));
        return `| ${day} | ${ids.size} | ${tags.filter((tag) => ids.has(tag.id)).length} |`;
      }),
  ].join("\n");
};

/** Counts the tag files in `<dir>/tags` against the chunks in `<dir>/chunks`. */
export const countDir = (dir: string) => {
  const names = (sub: string, ext: string) =>
    NodeFS.existsSync(NodePath.join(dir, sub))
      ? NodeFS.readdirSync(NodePath.join(dir, sub))
          .filter((n) => n.endsWith(ext))
          .toSorted()
      : [];
  const chunkNames = names("chunks", ".md").map((n) => n.replace(/\.md$/, ""));
  const days = messageDays(
    chunkNames.map((n) => NodeFS.readFileSync(NodePath.join(dir, "chunks", `${n}.md`), "utf8")),
  );
  const tagsByChunk = new Map(
    names("tags", ".jsonl").map((n) => [
      n.replace(/\.jsonl$/, ""),
      parseTags(NodeFS.readFileSync(NodePath.join(dir, "tags", n), "utf8")),
    ]),
  );
  return countReport(days, tagsByChunk, chunkNames);
};
