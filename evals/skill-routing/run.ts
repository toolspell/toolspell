#!/usr/bin/env node
// `vp run eval:skills [--skill <id>... | --all] [--provider claude|codex] [--samples <n>] [--personal]`,
// or `vp run eval:skills optimize <skill> [--variants <n>]`. See evals/skill-routing/README.md.
// The eval shape and the sampling rule are adapted from T3 Code's evals (MIT).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  checkReceipts,
  inputHash,
  readReceipts,
  RECEIPTS,
  staleSkills,
  writeReceipts,
} from "../../scripts/lib/receipts.ts";
import { readSkills, unroutable } from "../../scripts/lib/skills.ts";
import { loadCases, type RoutingCase } from "./cases.ts";
import { runClaude } from "./claude.ts";
import { runCodex } from "./codex.ts";
import { optimize } from "./optimize.ts";
import { markdown, recordResults } from "./receipt.ts";
import { skipWhenAllErrored, type ProviderId, type ProviderRun } from "./providers.ts";
import { differences, formatResults, type Results } from "./report.ts";
import { createRunDir, repoOverrides, type Variants } from "./workspace.ts";

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    skill: { type: "string", multiple: true },
    provider: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    personal: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    variants: { type: "string", default: "4" },
  },
});

const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

const providers = (values.provider ?? ["claude", "codex"]).map((provider) =>
  provider === "claude" || provider === "codex" ? provider : fail(`Unknown provider ${provider}.`),
);
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 1)
  fail("--samples takes a whole number of at least 1.");

const overrides = repoOverrides();
if (overrides.length > 0) {
  fail(
    `AGENTS.override.md replaces the instructions under test: ${overrides.join(", ")}. Remove it first.`,
  );
}
if (
  values.personal &&
  NodeFS.existsSync(NodePath.join(NodeOS.homedir(), ".codex", "AGENTS.override.md"))
) {
  fail(
    "~/.codex/AGENTS.override.md replaces your Codex instructions entirely; a personal run would not show them.",
  );
}

// Default models: each harness's latest, as its alias resolves. Screening uses small ones.
const MODELS: Record<"default" | "screen", Record<ProviderId, string | undefined>> = {
  default: {
    claude: process.env.TOOLSPELL_EVAL_CLAUDE_MODEL,
    codex: process.env.TOOLSPELL_EVAL_CODEX_MODEL,
  },
  screen: {
    claude: process.env.TOOLSPELL_EVAL_CLAUDE_SCREEN_MODEL ?? "haiku",
    codex: process.env.TOOLSPELL_EVAL_CODEX_SCREEN_MODEL,
  },
};

const runDir = createRunDir();
const RUNNERS = { claude: runClaude, codex: runCodex };

const evaluate = async (
  cases: ReadonlyArray<RoutingCase>,
  options: {
    variants?: Variants;
    personal?: boolean;
    screen?: boolean;
    only?: ReadonlyArray<ProviderId>;
  },
): Promise<Results> => {
  const selected = (options.only ?? providers).filter(
    (provider) => !options.screen || provider === "claude" || MODELS.screen.codex !== undefined,
  );
  const entries = await Promise.all(
    selected.map(async (provider) => {
      const run: ProviderRun = {
        runDir: NodePath.join(runDir, `${Date.now()}-${provider}`),
        cases,
        samples,
        model: MODELS[options.screen ? "screen" : "default"][provider],
        variants: options.variants ?? {},
        personal: options.personal ?? false,
      };
      NodeFS.mkdirSync(run.runDir, { recursive: true });
      return [provider, skipWhenAllErrored(await RUNNERS[provider](run))] as const;
    }),
  );
  return Object.fromEntries(entries);
};

const anyRan = (results: Results) =>
  Object.values(results).some((result) => result?.status === "ran");
const log = (text: string) => process.stdout.write(`${text}\n\n`);

const skills = readSkills().filter((skill) => !skill.manual);
const [command, target] = positionals;

if (command === "optimize") {
  const skill =
    skills.find((entry) => entry.id === target) ??
    fail(`Name a skill: ${skills.map((s) => s.id).join(", ")}.`);
  await optimize({
    skill,
    others: skills.filter((entry) => entry.id !== skill.id),
    cases: loadCases(skill.id),
    count: Number(values.variants),
    runDir,
    log,
    evaluate: (cases, description, screen) =>
      evaluate(cases, { variants: { [skill.id]: description }, screen }),
  });
} else if (command !== undefined) {
  fail(`Unknown command ${command}. Run without one to evaluate, or use optimize <skill>.`);
} else {
  const receipts = readReceipts();
  const stale = staleSkills(skills, receipts).map((skill) => skill.id);
  const everything = values.all || values.personal;
  const selected = values.skill ?? (everything ? skills.map((skill) => skill.id) : stale);
  const rejected = unroutable(selected, readSkills());
  if (rejected.length > 0) fail(rejected.join("\n"));
  if (selected.length === 0) {
    const { errors } = checkReceipts(skills, receipts);
    if (errors.length > 0) fail(`The current receipts fail the check:\n${errors.join("\n")}`);
    log(
      `Every skill's receipt in ${RECEIPTS} is current; nothing to run. Pass --all to run anyway.`,
    );
    process.exit(0);
  }
  const chosen = skills.filter((skill) => selected.includes(skill.id));
  const hashes = new Map(chosen.map((skill) => [skill.id, inputHash(skill)]));
  const cases = selected.flatMap((id) => loadCases(id));
  const repo = await evaluate(cases, {});
  log(formatResults("Skill routing, repository instructions only:", cases, repo));
  const edited = readSkills().filter(
    (skill) => hashes.has(skill.id) && inputHash(skill) !== hashes.get(skill.id),
  );
  if (edited.length > 0) {
    fail(`${edited.map((skill) => skill.id).join(", ")} changed during the run; rerun the eval.`);
  }
  if (values.personal) {
    // A comparison only: the repository run here is the baseline, never a recorded result.
    if (!anyRan(repo)) fail("No provider ran; see the warnings above.");
  } else {
    const updated = recordResults(
      receipts,
      chosen,
      cases,
      repo,
      new Date().toISOString().slice(0, 10),
    );
    writeReceipts(updated);
    const { errors, warnings } = checkReceipts(chosen, updated);
    log(
      [
        `Wrote ${RECEIPTS}. Commit it with the change, and add this to the PR description:`,
        "",
        markdown(updated, cases),
        ...[...errors, ...warnings].map((line) => `WARNING ${line}`),
      ].join("\n"),
    );
    // The receipt is written anyway, so a maintainer can waive a run no provider could make.
    if (errors.length > 0 && anyRan(repo)) {
      fail("The receipt check fails; see the warnings above. The agent-docs test will fail too.");
    }
    if (!anyRan(repo)) {
      fail(
        "No provider ran. At least one of Claude Code and Codex must run; see the warnings above. " +
          `To accept the change anyway, set "waived" with the reason in ${RECEIPTS}.`,
      );
    }
  }
  if (values.personal) {
    const personal = await evaluate(cases, { personal: true });
    log(formatResults("Skill routing, with your own instructions (local only):", cases, personal));
    const changed = differences(cases, repo, personal);
    log(
      changed.length === 0
        ? "Your own instructions do not change routing."
        : `Your own instructions change routing:\n${changed.join("\n")}`,
    );
  }
}
