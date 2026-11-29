import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const CASES_DIR = NodePath.join(import.meta.dirname, "cases");

export interface RoutingCase {
  /** Unique across skills: `<skill>--<case>`. */
  readonly id: string;
  readonly skill: string;
  readonly prompt: string;
  /** The skill an agent should load, or null for a control where none fits. */
  readonly expect: string | null;
  /** Where the case came from: a thread, PR, issue, or the skill's own scope. */
  readonly source: string;
  /** Kept out of `optimize`'s screening, so a variant cannot be tuned to it. */
  readonly holdout: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const parseCases = (skill: string, json: string): ReadonlyArray<RoutingCase> => {
  const entries: unknown = JSON.parse(json);
  if (!Array.isArray(entries)) throw new Error(`cases/${skill}.json must hold an array.`);
  const seen = new Set<string>();
  return entries.map((entry, index) => {
    const where = `cases/${skill}.json[${index}]`;
    if (!isRecord(entry)) throw new Error(`${where} must be an object.`);
    const { id, prompt, expect, source, holdout } = entry;
    if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id)) throw new Error(`${where}.id`);
    if (seen.has(id)) throw new Error(`${where}.id repeats ${id}.`);
    seen.add(id);
    if (typeof prompt !== "string" || prompt.trim() === "") throw new Error(`${where}.prompt`);
    if (expect !== null && typeof expect !== "string") throw new Error(`${where}.expect`);
    if (typeof source !== "string" || source === "") throw new Error(`${where}.source`);
    if (holdout !== undefined && typeof holdout !== "boolean") throw new Error(`${where}.holdout`);
    return { id: `${skill}--${id}`, skill, prompt, expect, source, holdout: holdout ?? false };
  });
};

export const loadCases = (skill: string): ReadonlyArray<RoutingCase> => {
  const file = NodePath.join(CASES_DIR, `${skill}.json`);
  if (!NodeFS.existsSync(file)) {
    throw new Error(`No routing cases for ${skill}. Add evals/skill-routing/cases/${skill}.json.`);
  }
  return parseCases(skill, NodeFS.readFileSync(file, "utf8"));
};
