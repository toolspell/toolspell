import type { RoutingCase } from "./cases.ts";
import { verdict } from "./grade.ts";
import type { ProviderId, ProviderResult } from "./providers.ts";

export type Results = Readonly<Partial<Record<ProviderId, ProviderResult>>>;

const cell = (result: ProviderResult | undefined, caseId: string) => {
  if (result?.status !== "ran") return "-";
  const { passed, graded, errored, ok } = verdict(result.samples[caseId] ?? []);
  return `${ok ? "ok" : "FAIL"} ${passed}/${graded}${errored > 0 ? ` (${errored} errored)` : ""}`;
};

/** A plain table for the terminal, so an agent running the eval can read and react to it. */
export const formatResults = (
  title: string,
  cases: ReadonlyArray<RoutingCase>,
  results: Results,
) => {
  const providers = Object.keys(results) as ReadonlyArray<ProviderId>;
  const header = providers.map((provider) => {
    const result = results[provider];
    return result?.status === "ran" ? `${provider} (${result.model})` : provider;
  });
  const rows = cases.map((entry) => [
    entry.id,
    entry.expect ?? "none",
    ...providers.map((provider) => cell(results[provider], entry.id)),
  ]);
  const table = [["case", "expects", ...header], ...rows];
  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)));
  const lines = table.map((row) =>
    row.map((text, column) => text.padEnd(widths[column]!)).join("  "),
  );
  const notes = providers.flatMap((provider) => {
    const result = results[provider];
    return result?.status === "skipped" ? [`WARNING ${provider} skipped: ${result.reason}`] : [];
  });
  return [title, ...lines, ...notes].join("\n");
};

/** Cases whose verdict differs between two runs of the same provider, such as repo vs personal. */
export const differences = (cases: ReadonlyArray<RoutingCase>, before: Results, after: Results) =>
  cases.flatMap((entry) =>
    (Object.keys(after) as ReadonlyArray<ProviderId>).flatMap((provider) => {
      const a = before[provider];
      const b = after[provider];
      if (a?.status !== "ran" || b?.status !== "ran") return [];
      const was = verdict(a.samples[entry.id] ?? []).ok;
      const now = verdict(b.samples[entry.id] ?? []).ok;
      return was === now
        ? []
        : [`${provider} ${entry.id}: ${was ? "ok" : "FAIL"} -> ${now ? "ok" : "FAIL"}`];
    }),
  );
