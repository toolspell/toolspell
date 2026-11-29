import type { Skill } from "../../scripts/lib/skills.ts";
import {
  inputHash,
  regressed,
  ungraded,
  type Baseline,
  type CaseScores,
  type ProviderReceipt,
  type Receipts,
} from "../../scripts/lib/receipts.ts";
import type { RoutingCase } from "./cases.ts";
import { verdict } from "./grade.ts";
import type { ProviderId } from "./providers.ts";
import type { Results } from "./report.ts";

const PROVIDERS: ReadonlyArray<ProviderId> = ["claude", "codex"];

const shortId = (entry: RoutingCase) => entry.id.slice(entry.skill.length + 2);

/** The scores a new run must not fall below. A run that regressed never becomes the baseline. */
const accepted = (previous: ProviderReceipt | undefined): Baseline | undefined => {
  if (previous?.status === "skipped") return previous.baseline;
  if (previous === undefined) return undefined;
  const failed =
    previous.before !== undefined && regressed(previous.before, previous.cases).length > 0;
  const base = failed ? previous.before! : previous.cases;
  // A case no sample graded keeps its earlier score as the baseline.
  const cases = Object.fromEntries(
    Object.entries(base).map(([id, score]) => [
      id,
      ungraded(score) && previous.before?.[id] !== undefined ? previous.before[id] : score,
    ]),
  );
  return { model: previous.model, cases };
};

export const providerReceipt = (
  result: Results[ProviderId],
  cases: ReadonlyArray<RoutingCase>,
  previous: ProviderReceipt | undefined,
  current: boolean,
  date: string,
): ProviderReceipt => {
  const baseline = accepted(previous);
  const skipped = (reason: string): ProviderReceipt => ({
    status: "skipped",
    reason,
    ...(baseline ? { baseline } : {}),
  });
  // A run of one provider keeps the other's result while the skill's inputs are unchanged.
  if (result === undefined) {
    return current && previous ? previous : skipped("not selected in this run");
  }
  if (result.status === "skipped") return skipped(result.reason);
  const scores: CaseScores = Object.fromEntries(
    cases.map((entry) => {
      const { passed, graded } = verdict(result.samples[entry.id] ?? []);
      return [shortId(entry), `${passed}/${graded}`];
    }),
  );
  const before = baseline?.model === result.model ? baseline.cases : undefined;
  return {
    status: "ran",
    model: result.model,
    harness: result.harness,
    date,
    cases: scores,
    ...(before ? { before } : {}),
  };
};

/** The receipts with every evaluated skill's entry replaced by this run's results. */
export const recordResults = (
  receipts: Receipts,
  skills: ReadonlyArray<Skill>,
  cases: ReadonlyArray<RoutingCase>,
  results: Results,
  date: string,
): Receipts => ({
  ...receipts,
  ...Object.fromEntries(
    skills.map((skill) => {
      const own = cases.filter((entry) => entry.skill === skill.id);
      const hash = inputHash(skill);
      const current = receipts[skill.id]?.inputHash === hash;
      const providers = Object.fromEntries(
        PROVIDERS.map((provider) => [
          provider,
          providerReceipt(
            results[provider],
            own,
            receipts[skill.id]?.providers[provider],
            current,
            date,
          ),
        ]),
      );
      return [skill.id, { inputHash: hash, providers }];
    }),
  ),
});

const change = (receipt: ProviderReceipt | undefined, id: string) => {
  if (receipt?.status !== "ran") return "skipped";
  const after = receipt.cases[id] ?? "-";
  const before = receipt.before?.[id];
  return before === undefined || before === after ? after : `${before} -> ${after}`;
};

/** A Markdown summary of the evaluated skills, for the PR description. */
export const markdown = (receipts: Receipts, cases: ReadonlyArray<RoutingCase>) => {
  const skills = [...new Set(cases.map((entry) => entry.skill))];
  return skills
    .map((id) => {
      const receipt = receipts[id];
      const header = PROVIDERS.map((provider) => {
        const entry = receipt?.providers[provider];
        return entry?.status === "ran" ? `${provider} (${entry.model})` : provider;
      });
      const rows = cases
        .filter((entry) => entry.skill === id)
        .map((entry) =>
          [
            shortId(entry),
            entry.expect ?? "none",
            ...PROVIDERS.map((p) => change(receipt?.providers[p], shortId(entry))),
          ]
            .map((text) => ` ${text} `)
            .join("|"),
        );
      const skipped = PROVIDERS.flatMap((provider) => {
        const entry = receipt?.providers[provider];
        return entry?.status === "skipped" ? [`- ${provider} skipped: ${entry.reason}`] : [];
      });
      return [
        `**${id}** (passed/graded samples per case)`,
        "",
        `| case | expects | ${header.join(" | ")} |`,
        `|${" --- |".repeat(2 + PROVIDERS.length)}`,
        ...rows.map((row) => `|${row}|`),
        ...(skipped.length > 0 ? ["", ...skipped] : []),
      ].join("\n");
    })
    .join("\n\n");
};
