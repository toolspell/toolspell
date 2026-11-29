import type { RoutingCase } from "./cases.ts";
import type { Sample } from "./grade.ts";
import type { Variants } from "./workspace.ts";

export type ProviderId = "claude" | "codex";

export interface ProviderRun {
  readonly runDir: string;
  readonly cases: ReadonlyArray<RoutingCase>;
  readonly samples: number;
  /** A model alias or id; undefined runs the harness's own default, its latest model. */
  readonly model: string | undefined;
  readonly variants: Variants;
  /** Adds the developer's own instructions, to see whether they change routing. Never recorded. */
  readonly personal: boolean;
}

export type ProviderResult =
  | {
      readonly status: "ran";
      readonly model: string;
      readonly harness: string;
      readonly samples: Readonly<Record<string, ReadonlyArray<Sample>>>;
    }
  | { readonly status: "skipped"; readonly reason: string };

/** Errored samples of a run that never reached a model are a skipped provider, not a result. */
export const skipWhenAllErrored = (result: ProviderResult): ProviderResult => {
  if (result.status !== "ran") return result;
  const all = Object.values(result.samples).flat();
  const first = all.find((sample) => sample.outcome === "error");
  return all.length > 0 && all.every((sample) => sample.outcome === "error")
    ? { status: "skipped", reason: first?.detail ?? "every sample errored" }
    : result;
};
