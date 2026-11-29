// GPT models run in Codex through `codex exec`, one fresh process per sample, in a repository copy
// holding only AGENTS.md and the skills. CODEX_HOME and HOME are empty directories of the run, so
// the developer's ~/.codex/AGENTS.md, config, rules and personal skills stay out. Read-only sandbox,
// no approvals, no web search; the process ends as soon as the agent opens a SKILL.md.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { RoutingCase } from "./cases.ts";
import { codexSkillRead, gradeLoaded, type Sample } from "./grade.ts";
import { pool, run, tail, version } from "./process.ts";
import type { ProviderResult, ProviderRun } from "./providers.ts";
import { createRepoCopy } from "./workspace.ts";

const PROVIDER = "toolspell_eval";
// Without a skill read after this many commands, the agent has decided against loading one.
const MAX_COMMANDS = 4;

/** How Codex reaches a model, from .env; never a copy of the developer's ChatGPT login. */
const auth = (): { args: ReadonlyArray<string>; env: Record<string, string> } | string => {
  const { TOOLSPELL_EVAL_CODEX_PROXY_URL: url, TOOLSPELL_EVAL_CODEX_PROXY_KEY: key } = process.env;
  const apiKey = process.env.TOOLSPELL_EVAL_CODEX_API_KEY;
  if (url && key) {
    return {
      args: [
        "-c",
        `model_provider="${PROVIDER}"`,
        "-c",
        `model_providers.${PROVIDER}.name="Toolspell eval proxy"`,
        "-c",
        `model_providers.${PROVIDER}.base_url=${JSON.stringify(url)}`,
        "-c",
        `model_providers.${PROVIDER}.wire_api="responses"`,
        // The header names the variable; the key itself never lands in a file.
        "-c",
        `model_providers.${PROVIDER}.env_http_headers={"X-Api-Key"="TOOLSPELL_EVAL_CODEX_PROXY_KEY"}`,
      ],
      env: { TOOLSPELL_EVAL_CODEX_PROXY_KEY: key },
    };
  }
  if (apiKey) return { args: [], env: { CODEX_API_KEY: apiKey } };
  return "Set TOOLSPELL_EVAL_CODEX_PROXY_URL and TOOLSPELL_EVAL_CODEX_PROXY_KEY, or TOOLSPELL_EVAL_CODEX_API_KEY, in .env.";
};

const SAFE = [
  "--ephemeral",
  "--json",
  "--sandbox",
  "read-only",
  "--ignore-rules",
  "-c",
  'approval_policy="never"',
  "-c",
  'web_search="disabled"',
];

const sample = async (
  entry: RoutingCase,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Sample> => {
  let loaded: string | undefined;
  let commands = 0;
  let failure: string | undefined;
  const result = await run("codex", ["exec", ...args, entry.prompt], {
    cwd,
    env,
    timeoutMs: 180_000,
    onLine: (line) => {
      let event: {
        type?: string;
        item?: { type?: string };
        message?: string;
        error?: { message?: string };
      };
      try {
        event = JSON.parse(line);
      } catch {
        return false;
      }
      loaded ??= codexSkillRead(event);
      if (loaded !== undefined) return true;
      if (event.type === "item.started" && event.item?.type === "command_execution") commands += 1;
      if (event.type === "error" || event.type === "turn.failed") {
        failure = event.message ?? event.error?.message ?? line;
      }
      return commands >= MAX_COMMANDS || event.type === "turn.completed";
    },
  });
  if (loaded !== undefined) return { outcome: gradeLoaded(entry.expect, loaded), detail: loaded };
  const decided = commands >= MAX_COMMANDS || result.stdout.includes('"turn.completed"');
  if (decided && failure === undefined)
    return { outcome: gradeLoaded(entry.expect, undefined), detail: "none" };
  return {
    outcome: "error",
    detail: failure ?? `codex exited ${result.code}: ${tail(result.stderr)}`,
  };
};

export const runCodex = async (options: ProviderRun): Promise<ProviderResult> => {
  const harness = await version("codex");
  if (harness === undefined) return { status: "skipped", reason: "Codex is not installed." };
  const access = auth();
  if (typeof access === "string") return { status: "skipped", reason: access };

  const label = options.personal ? "codex-personal" : "codex";
  const base = NodePath.join(options.runDir, label);
  const home = NodePath.join(base, "home");
  const codexHome = NodePath.join(base, "codex-home");
  NodeFS.mkdirSync(home, { recursive: true });
  NodeFS.mkdirSync(codexHome, { recursive: true });
  if (options.personal) {
    const userInstructions = NodePath.join(NodeOS.homedir(), ".codex", "AGENTS.md");
    if (NodeFS.existsSync(userInstructions)) {
      NodeFS.copyFileSync(userInstructions, NodePath.join(codexHome, "AGENTS.md"));
    }
  }
  const repo = createRepoCopy(base, options.variants);
  const env = {
    PATH: process.env.PATH ?? "",
    LANG: process.env.LANG ?? "en_US.UTF-8",
    HOME: home,
    CODEX_HOME: codexHome,
    ...access.env,
  };
  const args = [...SAFE, ...access.args, ...(options.model ? ["--model", options.model] : [])];

  // The skill catalog the model will see, checked before any paid sample.
  const preview = await run("codex", ["debug", "prompt-input", ...access.args, "list skills"], {
    cwd: repo,
    env,
    timeoutMs: 60_000,
  });
  if (preview.code === 0) {
    const ids = [
      ...new Set(options.cases.flatMap((entry) => (entry.expect ? [entry.expect] : []))),
    ];
    const missing = ids.filter((id) => !preview.stdout.includes(id));
    if (missing.length > 0) {
      return {
        status: "skipped",
        reason: `Codex does not list these skills: ${missing.join(", ")}`,
      };
    }
  }

  const tasks = options.cases.flatMap((entry) =>
    Array.from({ length: options.samples }, () => async () => ({
      entry,
      result: await sample(entry, args, repo, env),
    })),
  );
  const done = await pool(4, tasks);
  const samples: Record<string, Array<Sample>> = {};
  for (const { entry, result } of done) (samples[entry.id] ??= []).push(result);
  return { status: "ran", model: options.model ?? "default", harness, samples };
};
