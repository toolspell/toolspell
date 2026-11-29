// Searches for a shorter description that routes at least as well: a model writes variants, small
// models screen them shortest first on the non-holdout cases, and the default models confirm the
// winner on every case, holdouts included. It prints a suggestion and never edits a skill.
import type { Skill } from "../../scripts/lib/skills.ts";
import { overlayFile } from "../../scripts/lib/skills.ts";
import type { RoutingCase } from "./cases.ts";
import { verdict } from "./grade.ts";
import { run, tail } from "./process.ts";
import type { ProviderId } from "./providers.ts";
import { formatResults, type Results } from "./report.ts";

export interface Evaluate {
  (cases: ReadonlyArray<RoutingCase>, description: string, screen: boolean): Promise<Results>;
}

const chars = (text: string) => [...text].length;
const INCONCLUSIVE =
  "Inconclusive: no provider ran both sides of the comparison; see the warnings.";

const regressions = (cases: ReadonlyArray<RoutingCase>, before: Results, after: Results) =>
  cases.filter((entry) =>
    (Object.keys(before) as ReadonlyArray<ProviderId>).some((provider) => {
      const a = before[provider];
      const b = after[provider];
      if (a?.status !== "ran") return false;
      const was = verdict(a.samples[entry.id] ?? []).ok;
      return was && (b?.status !== "ran" || !verdict(b.samples[entry.id] ?? []).ok);
    }),
  );

/** A comparison counts only when some provider graded both sides; otherwise it is inconclusive. */
export const comparable = (before: Results, after: Results) =>
  (Object.keys(before) as ReadonlyArray<ProviderId>).some(
    (provider) => before[provider]?.status === "ran" && after[provider]?.status === "ran",
  );

/** Parses the variants out of the writer's reply: a JSON array of strings, possibly in prose. */
export const parseVariants = (reply: string, current: string): ReadonlyArray<string> => {
  const start = reply.indexOf("[");
  const end = reply.lastIndexOf("]");
  if (start === -1 || end < start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return [...new Set(parsed.filter((item): item is string => typeof item === "string"))]
    .map((item) => item.trim())
    .filter((item) => item !== "" && !item.includes("—") && chars(item) < chars(current))
    .filter((item) => chars(item) <= 1024)
    .toSorted((a, b) => chars(a) - chars(b));
};

const writeVariants = async (
  skill: Skill,
  others: ReadonlyArray<Skill>,
  cases: ReadonlyArray<RoutingCase>,
  count: number,
  cwd: string,
) => {
  const prompt = [
    `Write ${count} shorter alternatives to the description of the agent skill "${skill.id}".`,
    "An agent sees only the name and description of each skill and decides from them alone whether",
    "to load the skill. Keep every trigger the cases below need; drop words that do not change the",
    "decision. Do not use em dashes. Reply with only a JSON array of strings, shortest first.",
    "",
    `Current description (${chars(skill.listed.description ?? "")} characters):`,
    skill.listed.description ?? "",
    "",
    "Other skills in the same listing, which must keep their own prompts:",
    ...others.map((other) => `- ${other.id}: ${other.listed.description ?? ""}`),
    "",
    "Cases (prompt -> skill the agent should load, or none):",
    ...cases.map((entry) => `- ${JSON.stringify(entry.prompt)} -> ${entry.expect ?? "none"}`),
  ].join("\n");
  const result = await run("claude", ["-p", "--model", "opus", "--output-format", "json", prompt], {
    cwd,
    env: process.env,
    timeoutMs: 10 * 60_000,
  });
  if (result.code !== 0) throw new Error(`Writing variants failed: ${tail(result.stderr)}`);
  const { result: reply } = JSON.parse(result.stdout) as { result?: string };
  return parseVariants(reply ?? "", skill.listed.description ?? "");
};

export const optimize = async (options: {
  readonly skill: Skill;
  readonly others: ReadonlyArray<Skill>;
  readonly cases: ReadonlyArray<RoutingCase>;
  readonly count: number;
  readonly runDir: string;
  readonly evaluate: Evaluate;
  readonly log: (text: string) => void;
}) => {
  const { skill, cases, evaluate, log } = options;
  const current = skill.listed.description ?? "";
  const screening = cases.filter((entry) => !entry.holdout);
  const variants = await writeVariants(
    skill,
    options.others,
    screening,
    options.count,
    options.runDir,
  );
  if (variants.length === 0) return log("The writer returned no usable shorter variant.");

  const baseline = await evaluate(screening, current, true);
  log(formatResults(`Screening baseline (${chars(current)} characters)`, screening, baseline));
  let winner: string | undefined;
  for (const variant of variants) {
    const results = await evaluate(screening, variant, true);
    log(formatResults(`Variant (${chars(variant)} characters): ${variant}`, screening, results));
    if (!comparable(baseline, results)) return log(INCONCLUSIVE);
    if (regressions(screening, baseline, results).length === 0) {
      winner = variant;
      break;
    }
  }
  if (winner === undefined) return log("Every variant lost a case the current description passes.");

  const before = await evaluate(cases, current, false);
  const after = await evaluate(cases, winner, false);
  log(formatResults("Confirm: current description", cases, before));
  log(formatResults("Confirm: shortest passing variant", cases, after));
  if (!comparable(before, after)) return log(INCONCLUSIVE);
  const lost = regressions(cases, before, after);
  if (lost.length > 0) {
    return log(
      `The variant lost ${lost.map((entry) => entry.id).join(", ")} on the default models.`,
    );
  }
  const apply =
    skill.upstream === undefined
      ? `Replace the description in ${skill.file} with it.`
      : `${skill.id} comes from ${skill.upstream}, whose updates overwrite SKILL.md. Save it as ` +
        `{"description": <text>} in ${overlayFile(skill.id)}, then run \`vp run fix:agent-docs\`.`;
  log(
    [
      `Suggestion for ${skill.id}: ${chars(current)} -> ${chars(winner)} characters.`,
      winner,
      apply,
      "Then run `vp run eval:skills` to record the result.",
    ].join("\n"),
  );
};
