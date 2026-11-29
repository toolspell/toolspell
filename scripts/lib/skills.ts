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
}

const LISTED = ["name", "description", "when_to_use"] as const;

/** Top-level keys of simple YAML front matter, with nested maps as `parent.child`. */
const parseFrontMatter = (text: string): Readonly<Record<string, string>> => {
  const block = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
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

const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, "$2");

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
    .map((file) => ({
      id: NodePath.basename(NodePath.dirname(file)),
      file,
      listed: listedFields(NodeFS.readFileSync(NodePath.join(root, file), "utf8")),
    }))
    .toSorted((a, b) => a.id.localeCompare(b.id));

export const listedBytes = (skill: Skill) =>
  Object.values(skill.listed).reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0);
