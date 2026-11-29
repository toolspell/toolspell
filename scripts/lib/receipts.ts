// Evals call paid models, so CI cannot run them. A developer runs `vp run eval:skills` locally and
// commits its receipt; the agent-docs test then checks, offline, that every skill's receipt
// matches what an agent sees today and that routing got no worse. Content hashes, not commit SHAs,
// so squash merges and stack rebases keep a receipt valid while a text change invalidates it.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Skill } from "./skills.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");
export const RECEIPTS = "evals/skill-routing/receipts.json";
const CASES = "evals/skill-routing/cases";

/** Passed and graded samples per case, such as "2/3". */
export type CaseScores = Readonly<Record<string, string>>;

export type ProviderReceipt =
  | {
      readonly status: "ran";
      readonly model: string;
      readonly harness: string;
      readonly date: string;
      readonly cases: CaseScores;
      /** The previous receipt's scores on the same model, which `cases` must not fall below. */
      readonly before?: CaseScores;
    }
  | {
      readonly status: "skipped";
      readonly reason: string;
      /** The last accepted scores, kept so a later run is still compared against them. */
      readonly baseline?: Baseline;
    };

export interface Baseline {
  readonly model: string;
  readonly cases: CaseScores;
}

export interface SkillReceipt {
  readonly inputHash: string;
  readonly providers: Readonly<Record<string, ProviderReceipt>>;
  /** Set by hand, with the reason, to accept a skill without a passing run. Reviewers see it. */
  readonly waived?: string;
}

export type Receipts = Readonly<Record<string, SkillReceipt>>;

/** What decides routing for a skill: its listed fields and its cases. Formatting does not count. */
export const inputHash = (skill: Skill) => {
  const file = NodePath.join(root, CASES, `${skill.id}.json`);
  const cases = NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : null;
  const text = JSON.stringify({ listed: skill.listed, cases });
  return `sha256:${NodeCrypto.createHash("sha256").update(text).digest("hex")}`;
};

export const readReceipts = (): Receipts => {
  const file = NodePath.join(root, RECEIPTS);
  return NodeFS.existsSync(file) ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as Receipts) : {};
};

export const writeReceipts = (receipts: Receipts) => {
  const sorted = Object.fromEntries(
    Object.entries(receipts).toSorted(([a], [b]) => a.localeCompare(b)),
  );
  NodeFS.writeFileSync(NodePath.join(root, RECEIPTS), `${JSON.stringify(sorted, null, 2)}\n`);
};

const counts = (score: string | undefined) => {
  const [passed = 0, graded = 0] = (score ?? "").split("/").map(Number);
  return { passed, graded };
};
const caseOk = (score: string | undefined) => {
  const { passed, graded } = counts(score);
  return graded > 0 && passed * 2 > graded;
};
/** A case whose every sample errored says nothing about routing. */
export const ungraded = (score: string | undefined) => counts(score).graded === 0;

/** Cases that passed in `before` and fail now; ungraded cases are inconclusive, not worse. */
export const regressed = (before: CaseScores, after: CaseScores) =>
  Object.keys(before).filter(
    (id) => id in after && caseOk(before[id]) && !ungraded(after[id]) && !caseOk(after[id]),
  );

export const staleSkills = (skills: ReadonlyArray<Skill>, receipts: Receipts) =>
  skills.filter((skill) => receipts[skill.id]?.inputHash !== inputHash(skill));

/** Errors fail the check; warnings are printed so a developer or agent notices them. */
export const checkReceipts = (skills: ReadonlyArray<Skill>, receipts: Receipts) => {
  const errors: Array<string> = [];
  const warnings: Array<string> = [];
  const rerun = (id: string) => `Run \`vp run eval:skills --skill ${id}\` and commit ${RECEIPTS}.`;
  for (const skill of skills) {
    const receipt = receipts[skill.id];
    if (receipt === undefined) {
      errors.push(`${skill.id} has no eval receipt. ${rerun(skill.id)}`);
      continue;
    }
    if (receipt.inputHash !== inputHash(skill)) {
      errors.push(
        `${skill.id}'s description or cases changed since its last eval. ${rerun(skill.id)}`,
      );
      continue;
    }
    if (receipt.waived !== undefined) {
      warnings.push(`${skill.id}'s eval is waived: ${receipt.waived}`);
      continue;
    }
    const providers = Object.entries(receipt.providers);
    if (!providers.some(([, provider]) => provider.status === "ran")) {
      errors.push(`No provider ran ${skill.id}'s eval; at least one must. ${rerun(skill.id)}`);
    }
    for (const [name, provider] of providers) {
      if (provider.status === "skipped") {
        warnings.push(`${skill.id}: ${name} was skipped (${provider.reason}).`);
        continue;
      }
      const open = Object.keys(provider.cases).filter((id) => ungraded(provider.cases[id]));
      if (open.length > 0) {
        warnings.push(`${skill.id}: ${name} graded no sample of ${open.join(", ")}; rerun it.`);
      }
      const lost = regressed(provider.before ?? {}, provider.cases);
      if (lost.length > 0) {
        errors.push(
          `${skill.id} routes worse on ${name} (${provider.model}): ${lost.join(", ")}. Fix the ` +
            `description or cases, or set "waived" with the reason in ${RECEIPTS}.`,
        );
      }
    }
  }
  return { errors, warnings };
};
