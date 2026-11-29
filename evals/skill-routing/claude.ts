// Claude models run in Claude Code through `claude plugin eval`: each sample is a fresh, isolated
// `claude -p` session with a temporary HOME, so the developer's CLAUDE.md never loads. The skills
// load as a small plugin, so the listing names them `toolspell-skills:<skill>`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { claudeGrader, claudeSample, PLUGIN, type Sample } from "./grade.ts";
import { run, tail, version } from "./process.ts";
import type { ProviderResult, ProviderRun } from "./providers.ts";
import { copySkills, ROOT } from "./workspace.ts";

const DEFAULT_MODEL = "opus";

const projectInstructions = (personal: boolean) => {
  const read = (path: string) => (NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : "");
  const parts = [
    ["AGENTS.md (project instructions, checked into the codebase)", read(`${ROOT}/AGENTS.md`)],
    ...(personal
      ? [
          [
            "~/.claude/CLAUDE.md (user's private global instructions)",
            read(`${NodeOS.homedir()}/.claude/CLAUDE.md`),
          ],
          [
            "CLAUDE.local.md (user's private project instructions)",
            read(`${ROOT}/CLAUDE.local.md`),
          ],
        ]
      : []),
  ];
  return parts
    .filter(([, text]) => text !== "")
    .map(([name, text]) => `Contents of ${name}:\n\n${text}`)
    .join("\n\n");
};

const casePrompt = (prompt: string, instructions: string) =>
  [
    "---",
    // The routing decision is the first tool call; a few turns leave room for a look around.
    "max_turns: 3",
    "timeout_seconds: 180",
    "allowed_tools: [Read, Glob, Grep, Skill]",
    "disallowed_tools: [Agent]",
    `append_system_prompt: ${JSON.stringify(instructions)}`,
    "---",
    "",
    prompt,
    "",
  ].join("\n");

const writePlugin = (dir: string, { cases, variants, personal }: ProviderRun) => {
  NodeFS.mkdirSync(NodePath.join(dir, ".claude-plugin"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: PLUGIN, version: "0.0.0", description: "Toolspell skills under eval" }),
  );
  copySkills(NodePath.join(dir, "skills"), variants);
  const instructions = projectInstructions(personal);
  for (const entry of cases) {
    const caseDir = NodePath.join(dir, "evals", entry.id);
    NodeFS.mkdirSync(NodePath.join(caseDir, "graders"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(caseDir, "prompt.md"),
      casePrompt(entry.prompt, instructions),
    );
    NodeFS.writeFileSync(NodePath.join(caseDir, "graders", "skill.md"), claudeGrader(entry.expect));
  }
};

interface EvalJson {
  readonly claudeVersion?: string;
  readonly partial?: boolean;
  readonly partialReason?: string;
  readonly cases?: ReadonlyArray<{
    readonly name: string;
    readonly arms?: { readonly with?: ReadonlyArray<Parameters<typeof claudeSample>[0]> };
  }>;
}

export const runClaude = async (options: ProviderRun): Promise<ProviderResult> => {
  const harness = await version("claude");
  if (harness === undefined) return { status: "skipped", reason: "Claude Code is not installed." };
  const dir = NodePath.join(options.runDir, options.personal ? "claude-personal" : "claude");
  writePlugin(dir, options);
  const model = options.model ?? DEFAULT_MODEL;
  const json = NodePath.join(dir, "result.json");
  const env = { ...process.env };
  const { TOOLSPELL_EVAL_CLAUDE_BASE_URL: baseUrl, TOOLSPELL_EVAL_CLAUDE_TOKEN: token } =
    process.env;
  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
  if (token) env.ANTHROPIC_AUTH_TOKEN = token;
  const result = await run(
    "claude",
    [
      "plugin",
      "eval",
      dir,
      "--model",
      model,
      "--runs",
      String(options.samples),
      "--ablation",
      "none",
      "--threshold",
      "0",
      "--disallow-tools",
      "Agent",
      "--no-publish",
      "--trust-plugin",
      "--concurrency",
      "4",
      "--max-cost-usd",
      process.env.TOOLSPELL_EVAL_MAX_COST_USD ?? "10",
      "--output-dir",
      NodePath.join(dir, "results"),
      "--json",
      json,
    ],
    { cwd: dir, env, timeoutMs: 60 * 60_000 },
  );
  if (!NodeFS.existsSync(json)) {
    return {
      status: "skipped",
      reason: `claude plugin eval failed: ${tail(result.stderr || result.stdout)}`,
    };
  }
  const parsed = JSON.parse(NodeFS.readFileSync(json, "utf8")) as EvalJson;
  // A partial suite, such as one stopped by the cost ceiling, is no complete evaluation.
  if (parsed.partial === true) {
    const reason = parsed.partialReason ?? "unknown";
    return { status: "skipped", reason: `claude plugin eval stopped early (${reason}).` };
  }
  const samples: Record<string, ReadonlyArray<Sample>> = {};
  for (const entry of parsed.cases ?? [])
    samples[entry.name] = (entry.arms?.with ?? []).map(claudeSample);
  return { status: "ran", model, harness: `claude ${parsed.claudeVersion ?? harness}`, samples };
};
