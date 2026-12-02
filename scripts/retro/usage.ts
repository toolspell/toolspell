// Usage numbers of the retro-funnel skill: tokens, model mix and tool wall time, read from
// transcripts. Counts only; no message text leaves a file.
import { inRange, readLines, type Block, type DateRange, type Usage } from "./transcripts.ts";

export interface FileUsage {
  readonly first: string | undefined;
  readonly last: string | undefined;
  readonly calls: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheCreate: number;
  /** Context size (input, cache read and cache creation tokens) of every call. */
  readonly contexts: ReadonlyArray<number>;
  readonly modelCalls: ReadonlyMap<string, number>;
  readonly toolSeconds: ReadonlyMap<string, { seconds: number; n: number }>;
}

export const family = (model: string | undefined) =>
  /opus|sonnet|haiku|fable/.exec(model ?? "")?.[0] ?? "other";

const BASH_KINDS: ReadonlyArray<readonly [string, RegExp]> = [
  ["check:changed", /check:changed/],
  ["tests", /vp test|vitest/],
  ["typecheck", /typecheck|tsgo/],
  ["lint/format", /vp (lint|fmt|check)\b|oxlint|knip/],
  ["install/build", /vp i\b|pnpm i|vp (run )?build/],
  ["git/gh", /^\s*(cd [^;&]+[;&]+\s*)?(gh|git) /],
];

/** A tool name without its MCP prefix, with Bash split by what the command does. */
export const toolKind = (name: string, input: Readonly<Record<string, unknown>> | undefined) => {
  const last = name.split("__").pop() ?? name;
  const base = /^[a-z0-9]+_([A-Z]\w*)$/.exec(last)?.[1] ?? last;
  if (base !== "Bash") return base;
  const command = typeof input?.command === "string" ? input.command : "";
  return `Bash:${BASH_KINDS.find(([, pattern]) => pattern.test(command))?.[0] ?? "other"}`;
};

export const readUsage = (lines: ReturnType<typeof readLines>): FileUsage => {
  const calls = new Map<string, { usage: Usage; model: string | undefined }>();
  const uses = new Map<string, { kind: string; at: number }>();
  const toolSeconds = new Map<string, { seconds: number; n: number }>();
  let first: string | undefined;
  let last: string | undefined;
  for (const line of lines) {
    const ts = line.timestamp;
    if (ts !== undefined && (line.type === "assistant" || line.type === "user")) {
      first ??= ts;
      last = ts;
    }
    const message = line.message;
    if (line.type === "assistant" && message !== undefined) {
      // A message streams in several lines; the one with the most output tokens is complete.
      const key = message.id ?? line.uuid ?? String(calls.size);
      const usage = message.usage ?? {};
      const previous = calls.get(key);
      if (
        previous === undefined ||
        (usage.output_tokens ?? 0) >= (previous.usage.output_tokens ?? 0)
      ) {
        calls.set(key, { usage, model: message.model });
      }
      for (const block of Array.isArray(message.content)
        ? (message.content as ReadonlyArray<Block>)
        : []) {
        if (block.type === "tool_use" && block.id !== undefined && ts !== undefined) {
          uses.set(block.id, { kind: toolKind(block.name ?? "", block.input), at: Date.parse(ts) });
        }
      }
    } else if (line.type === "user" && Array.isArray(message?.content) && ts !== undefined) {
      for (const block of message.content as ReadonlyArray<Block>) {
        const use = block.type === "tool_result" ? uses.get(block.tool_use_id ?? "") : undefined;
        if (use === undefined) continue;
        const entry = toolSeconds.get(use.kind) ?? { seconds: 0, n: 0 };
        toolSeconds.set(use.kind, {
          seconds: entry.seconds + (Date.parse(ts) - use.at) / 1000,
          n: entry.n + 1,
        });
      }
    }
  }
  const all = [...calls.values()];
  const sum = (pick: (usage: Usage) => number | undefined) =>
    all.reduce((total, call) => total + (pick(call.usage) ?? 0), 0);
  const modelCalls = new Map<string, number>();
  for (const call of all) {
    const name = family(call.model);
    modelCalls.set(name, (modelCalls.get(name) ?? 0) + 1);
  }
  return {
    first,
    last,
    calls: all.length,
    output: sum((u) => u.output_tokens),
    cacheRead: sum((u) => u.cache_read_input_tokens),
    cacheCreate: sum((u) => u.cache_creation_input_tokens),
    contexts: all
      .map(
        ({ usage: u }) =>
          (u.input_tokens ?? 0) +
          (u.cache_read_input_tokens ?? 0) +
          (u.cache_creation_input_tokens ?? 0),
      )
      .toSorted((a, b) => a - b),
    modelCalls,
    toolSeconds,
  };
};

export const minutes = (usage: FileUsage) =>
  usage.first === undefined || usage.last === undefined
    ? 0
    : (Date.parse(usage.last) - Date.parse(usage.first)) / 60_000;

/** The model family with the most calls, which stands for the whole agent. */
const mainFamily = (usage: FileUsage) =>
  [...usage.modelCalls].toSorted((a, b) => b[1] - a[1])[0]?.[0] ?? "other";

const mega = (n: number) => `${(n / 1e6).toFixed(1).replace(".", ",")} M`;
const quantile = (sorted: ReadonlyArray<number>, q: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;

// A session can span the range boundary, so count its lines inside the range, not whole files.
const usageIn = (files: ReadonlyArray<ReturnType<typeof readLines>>, range: DateRange) =>
  files
    .map((lines) =>
      readUsage(
        lines.filter((line) => line.timestamp !== undefined && inRange(line.timestamp, range)),
      ),
    )
    .filter((usage) => usage.first !== undefined);

export const usageReport = (
  mainFiles: ReadonlyArray<ReturnType<typeof readLines>>,
  subFiles: ReadonlyArray<ReturnType<typeof readLines>>,
  range: DateRange,
) => {
  const main = usageIn(mainFiles, range);
  const subs = usageIn(subFiles, range);
  const contexts = main.flatMap((u) => u.contexts).toSorted((a, b) => a - b);
  const subMinutes = subs.reduce((total, u) => total + minutes(u), 0);
  const byFamily = new Map<
    string,
    { n: number; output: number; cacheRead: number; minutes: number }
  >();
  for (const u of subs) {
    const name = mainFamily(u);
    const entry = byFamily.get(name) ?? { n: 0, output: 0, cacheRead: 0, minutes: 0 };
    byFamily.set(name, {
      n: entry.n + 1,
      output: entry.output + u.output,
      cacheRead: entry.cacheRead + u.cacheRead,
      minutes: entry.minutes + minutes(u),
    });
  }
  const notOpus = subMinutes - (byFamily.get("opus")?.minutes ?? 0);
  const tools = new Map<string, { seconds: number; n: number }>();
  for (const u of [...main, ...subs]) {
    for (const [kind, { seconds, n }] of u.toolSeconds) {
      const entry = tools.get(kind) ?? { seconds: 0, n: 0 };
      tools.set(kind, { seconds: entry.seconds + seconds, n: entry.n + n });
    }
  }
  const total = (pick: (u: FileUsage) => number, from: ReadonlyArray<FileUsage>) =>
    from.reduce((sum, u) => sum + pick(u), 0);
  const heavy = subs.length === 0 ? 0 : total((u) => u.cacheRead, subs) / subs.length;
  return [
    `Main sessions: ${main.length}, ${total((u) => u.calls, main)} calls, output ${mega(total((u) => u.output, main))}, cache read ${mega(total((u) => u.cacheRead, main))}, cache creation ${mega(total((u) => u.cacheCreate, main))}.`,
    `Main context per call: median ${quantile(contexts, 0.5)}, p90 ${quantile(contexts, 0.9)}, max ${quantile(contexts, 1)} tokens.`,
    `Subagents: ${subs.length}, ${Math.round(subMinutes)} agent-minutes, cache read ${mega(total((u) => u.cacheRead, subs))} (${mega(heavy)} per agent on average).`,
    `Agent time not on Opus: ${subMinutes === 0 ? "n/a" : `${Math.round((notOpus / subMinutes) * 100)} %`} (${Math.round(notOpus)} of ${Math.round(subMinutes)} minutes).`,
    "",
    "| Subagent model | Agents | Output | Cache read | Minutes |",
    "|---|---|---|---|---|",
    ...[...byFamily]
      .toSorted((a, b) => b[1].minutes - a[1].minutes)
      .map(
        ([name, e]) =>
          `| ${name} | ${e.n} | ${mega(e.output)} | ${mega(e.cacheRead)} | ${Math.round(e.minutes)} |`,
      ),
    "",
    "| Tool | Wall minutes | Calls |",
    "|---|---|---|",
    ...[...tools]
      .toSorted((a, b) => b[1].seconds - a[1].seconds)
      .slice(0, 12)
      .map(([kind, e]) => `| ${kind} | ${Math.round(e.seconds / 60)} | ${e.n} |`),
  ].join("\n");
};
