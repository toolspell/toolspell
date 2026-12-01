// Repository skills as an agent's skill listing shows them. Only these front matter fields reach the
// model before a skill loads: Claude Code lists name, description and when_to_use; Codex lists name
// and description, and some of its views prefer metadata.short-description.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dirname, "../..");
const SKILLS_DIR = ".agents/skills";

export interface Skill {
  readonly id: string;
  readonly file: string;
  readonly listed: Readonly<Record<string, string>>;
  /** Where a third-party skill came from; `gh skill update` rewrites it from there. */
  readonly upstream: string | undefined;
  /** Only a person invokes it, so no agent routes to it and it has no routing eval. */
  readonly manual: boolean;
}

const LISTED = ["name", "description", "when_to_use"] as const;

/** Top-level keys of simple YAML, with nested maps as `parent.child`. */
export const parseYamlFields = (block: string): Readonly<Record<string, string>> => {
  const fields: Record<string, string> = {};
  let key: string | undefined;
  let parent: string | undefined;
  for (const line of block.split("\n")) {
    const top = /^([\w-]+):\s*(.*)$/.exec(line);
    const nested = /^\s+([\w-]+):\s*(.*)$/.exec(line);
    if (top) {
      const [, name = "", value = ""] = top;
      parent = value === "" ? name : undefined;
      key = name;
      fields[name] = value === "|" || value === ">" ? "" : unquote(value);
    } else if (nested && parent !== undefined && fields[key ?? ""] === "") {
      const [, name = "", value = ""] = nested;
      fields[`${parent}.${name}`] = unquote(value);
    } else if (key !== undefined && line.trim() !== "") {
      fields[key] = `${fields[key] ?? ""} ${line.trim()}`.trim();
    }
  }
  return fields;
};

export const parseFrontMatter = (text: string) =>
  parseYamlFields(/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "");

const unquote = (value: string) => {
  const text = value.trim();
  // setDescription writes double-quoted values as JSON strings, which YAML reads the same way.
  if (/^".*"$/.test(text)) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (/^'.*'$/.test(text)) return text.slice(1, -1).replaceAll("''", "'");
  return text;
};

export const listedFields = (text: string): Readonly<Record<string, string>> => {
  const fields = parseFrontMatter(text);
  const keys = [...LISTED, "metadata.short-description"];
  return Object.fromEntries(keys.flatMap((key) => (fields[key] ? [[key, fields[key]]] : [])));
};

export const readSkills = (): ReadonlyArray<Skill> =>
  NodeFS.readdirSync(NodePath.join(root, SKILLS_DIR), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${SKILLS_DIR}/${entry.name}/SKILL.md`)
    .filter((file) => NodeFS.existsSync(NodePath.join(root, file)))
    .map((file) => {
      const text = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      const fields = parseFrontMatter(text);
      return {
        id: NodePath.basename(NodePath.dirname(file)),
        file,
        listed: listedFields(text),
        upstream: fields["metadata.github-repo"],
        manual: fields["disable-model-invocation"] === "true",
      };
    })
    .toSorted((a, b) => a.id.localeCompare(b.id));

/** Why each id gets no routing eval: a manual skill, or no skill by that name. */
export const unroutable = (ids: ReadonlyArray<string>, skills: ReadonlyArray<Skill>) =>
  ids.flatMap((id) => {
    const skill = skills.find((entry) => entry.id === id);
    if (skill === undefined) return [`${id}: no such skill.`];
    return skill.manual
      ? [`${id} is manual: no agent routes to it, so it has no routing eval.`]
      : [];
  });

export const listedBytes = (skill: Skill) =>
  Object.values(skill.listed).reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0);

/** Replaces the description in a SKILL.md's front matter, keeping every other line. */
export const setDescription = (text: string, description: string): string => {
  const [, block = ""] = /^---\n([\s\S]*?)\n---/.exec(text) ?? [];
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line.startsWith("description:"));
  if (start === -1) throw new Error("The front matter has no description to replace.");
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
  const plain = /^[\w(][^#]*$/.test(description) && !description.includes(": ");
  const value = plain ? description : JSON.stringify(description);
  lines.splice(start, (end === -1 ? lines.length : end) - start, `description: ${value}`);
  return text.replace(block, () => lines.join("\n"));
};

// A shorter description for a third-party skill lives here, since an update rewrites its SKILL.md.
const OVERLAYS_DIR = ".agents/skill-overlays";

export const overlayFile = (id: string) => `${OVERLAYS_DIR}/${id}.json`;

export const readOverlay = (id: string): string | undefined => {
  const path = NodePath.join(root, overlayFile(id));
  if (!NodeFS.existsSync(path)) return undefined;
  const { description } = JSON.parse(NodeFS.readFileSync(path, "utf8")) as {
    description?: unknown;
  };
  if (typeof description !== "string") throw new Error(`${overlayFile(id)} needs a description.`);
  return description;
};
