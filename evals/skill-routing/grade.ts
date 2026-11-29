// Plain logic shared by both providers, so it can be tested without a model.
export const PLUGIN = "toolspell-skills";

export type Outcome = "pass" | "fail" | "error";

export interface Sample {
  readonly outcome: Outcome;
  /** The skill the agent loaded, or why the sample errored. */
  readonly detail: string;
}

export interface CaseVerdict {
  readonly passed: number;
  /** Samples that reached a decision; errored samples are left out, as in T3 Code's evals. */
  readonly graded: number;
  readonly errored: number;
  readonly ok: boolean;
}

/** A case passes when more than half of its graded samples pass. */
export const verdict = (samples: ReadonlyArray<Sample>): CaseVerdict => {
  const passed = samples.filter((sample) => sample.outcome === "pass").length;
  const graded = samples.filter((sample) => sample.outcome !== "error").length;
  return {
    passed,
    graded,
    errored: samples.length - graded,
    ok: graded > 0 && passed * 2 > graded,
  };
};

export const gradeLoaded = (expected: string | null, loaded: string | undefined): Outcome =>
  (loaded ?? null) === expected ? "pass" : "fail";

const SKILL_FILE = /\.agents\/skills\/([\w-]+)\/SKILL\.md/;

/**
 * The repository skill a `codex exec --json` event shows the agent opening. Codex has no event of
 * its own for loading a skill; it reads the SKILL.md, which shows up as a command or tool call.
 */
export const codexSkillRead = (event: unknown): string | undefined => {
  if (typeof event !== "object" || event === null) return undefined;
  const { type, item } = event as { type?: unknown; item?: { type?: unknown } };
  if (type !== "item.started" && type !== "item.completed") return undefined;
  if (item?.type === "agent_message" || item?.type === "reasoning") return undefined;
  return SKILL_FILE.exec(JSON.stringify(item))?.[1];
};

/** The Claude grader for a case: the expected skill was loaded, or none of ours for a control. */
export const claudeGrader = (expected: string | null) =>
  expected === null
    ? `---\ntype: tool_used\ntool: Skill\ninput_match: '"skill"\\s*:\\s*"${PLUGIN}:'\nmin: 0\nmax: 0\narm: both\n---\n`
    : `---\ntype: tool_used\ntool: Skill\ninput_match: '"skill"\\s*:\\s*"(?:${PLUGIN}:)?${expected}"'\narm: both\n---\n`;

interface ClaudeRun {
  readonly error?: string | null;
  readonly graders?: ReadonlyArray<{ readonly passed?: boolean; readonly explanation?: string }>;
}

/** One run from `claude plugin eval --json`. A run that ended on an API error has no graders. */
export const claudeSample = (run: ClaudeRun): Sample => {
  const graders = run.graders ?? [];
  if (graders.length === 0) return { outcome: "error", detail: run.error ?? "not graded" };
  const passed = graders.every((grader) => grader.passed === true);
  return {
    outcome: passed ? "pass" : "fail",
    detail: graders.map((grader) => grader.explanation ?? "").join("; "),
  };
};
