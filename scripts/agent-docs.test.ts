// Agent-facing files are read on every turn, so their size is a real cost.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { markdownFiles } from "./fix-agent-docs.ts";
import { checkReceipts, readReceipts } from "./lib/receipts.ts";
import {
  listedBytes,
  overlayFile,
  parseFrontMatter,
  parseYamlFields,
  readOverlay,
  readSkills,
} from "./lib/skills.ts";

const root = NodePath.dirname(import.meta.dirname);
const MAX_AGENT_FILE_LINES = 300;

const tracked = markdownFiles();

const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

// Claude Code lists each role's name, description and tools; the body loads when the role runs.
// It skips a file without both name and description, such as a README.
const AGENTS_DIR = ".claude/agents";
const roles = tracked
  .filter((file) => file.startsWith(`${AGENTS_DIR}/`))
  .map((file) => parseFrontMatter(read(file)))
  .filter((fields) => fields.name && fields.description);

// What loads in every session, in bytes (about 4 per token). CLAUDE.md only imports AGENTS.md.
// A skill counts only the fields its listing shows; the body loads when the skill is used.
// A manual skill counts too: Codex still lists it.
const measureAlwaysLoaded = () => ({
  agentsMdBytes: bytes(read("AGENTS.md")),
  ...Object.fromEntries(readSkills().map((skill) => [`skill:${skill.id}`, listedBytes(skill)])),
  ...Object.fromEntries(
    roles.map((fields) => [
      `agent:${fields.name}`,
      bytes(fields.name ?? "") + bytes(fields.description ?? "") + bytes(fields.tools ?? ""),
    ]),
  ),
});
const BUDGET = "scripts/agent-context-budget.json";

const agentFiles = tracked.filter(
  (file) =>
    file === "AGENTS.md" ||
    file === "CLAUDE.md" ||
    file.startsWith(".agents/") ||
    file.startsWith(`${AGENTS_DIR}/`),
);

describe("agent docs", () => {
  it(`keeps every agent-facing file under ${MAX_AGENT_FILE_LINES} lines`, () => {
    const tooLong = agentFiles
      .map((file) => ({ file, lines: read(file).split("\n").length }))
      .filter(({ lines }) => lines > MAX_AGENT_FILE_LINES);
    expect(tooLong, "Split or trim these files").toEqual([]);
  });

  it(`matches the always-loaded context recorded in ${BUDGET}`, () => {
    expect(
      measureAlwaysLoaded(),
      `Update ${BUDGET} in the same commit; growth needs the maintainer's OK (see docs/internals/agent-context.md)`,
    ).toEqual(JSON.parse(read(BUDGET)));
  });

  // Codex cuts a description at 1,024 characters and the whole listing at about 8,000; Claude Code
  // cuts name, description and when_to_use together at 1,536.
  it("keeps the skill listing within what Claude Code and Codex show in full", () => {
    const skills = readSkills();
    const chars = (text = "") => [...text].length;
    const cut = skills.filter(
      ({ listed }) =>
        chars(listed.description) > 1024 ||
        chars(listed.name) + chars(listed.description) + chars(listed.when_to_use) > 1536,
    );
    expect(
      cut.map(({ id }) => id),
      "Shorten these skill descriptions",
    ).toEqual([]);
    const total = skills.reduce(
      (sum, { listed }) => sum + chars(listed.name) + chars(listed.description),
      0,
    );
    expect(total, "Codex drops skills from a listing over about 8,000 characters").toBeLessThan(
      8000,
    );
  });

  it("applies every skill description overlay", () => {
    const stale = readSkills().filter((skill) => {
      const overlay = readOverlay(skill.id);
      return overlay !== undefined && overlay !== skill.listed.description;
    });
    expect(
      stale.map((skill) => overlayFile(skill.id)),
      "A skill update replaced these descriptions. Run `vp run fix:agent-docs`",
    ).toEqual([]);
  });

  // Claude Code reads disable-model-invocation and Codex reads agents/openai.yaml; a skill set
  // manual in only one is still loaded on its own in the other.
  it("makes a manual skill manual in Claude Code and Codex alike", () => {
    const codexManual = (id: string) => {
      const file = `.agents/skills/${id}/agents/openai.yaml`;
      return (
        NodeFS.existsSync(NodePath.join(root, file)) &&
        parseYamlFields(read(file))["policy.allow_implicit_invocation"] === "false"
      );
    };
    const halfManual = readSkills().filter((skill) => skill.manual !== codexManual(skill.id));
    expect(
      halfManual.map(({ id }) => id),
      "Set disable-model-invocation: true in SKILL.md and policy.allow_implicit_invocation: false in agents/openai.yaml together",
    ).toEqual([]);
  });

  // Evals need paid models, so they run locally; this checks their committed receipts offline.
  it("has a current skill routing eval receipt for every skill an agent may load", () => {
    const routed = readSkills().filter((skill) => !skill.manual);
    const { errors, warnings } = checkReceipts(routed, readReceipts());
    for (const warning of warnings) console.warn(`Skill eval warning: ${warning}`);
    expect(errors).toEqual([]);
  });

  it("uses no em dashes in markdown", () => {
    const withDash = tracked.filter((file) => read(file).includes("—"));
    expect(
      withDash,
      "Run `vp run fix:agent-docs`, then rewrite the em dashes it lists and check its changes",
    ).toEqual([]);
  });
});
