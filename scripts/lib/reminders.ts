// What `check:changed` ends with: a short reminder for the agent, chosen by what changed and by
// whether the branch has an open PR, never a fixed banner. One line per kind; never more than five.
const CODE = /\.(?:[cm]?[jt]sx?)$/;
const MAX_LINES = 5;
const TEST = /\.test\.[cm]?[jt]sx?$/;

export const reminders = (files: ReadonlyArray<string>, hasOpenPr = false) => {
  const lines: Array<string> = [];
  const code = files.filter((file) => CODE.test(file) && !TEST.test(file));
  const docsTouched = files.some((file) => file.endsWith(".md") && !file.startsWith(".github/"));
  // In priority order: more than five apply only to a broad change, and the cap drops the last.
  if (hasOpenPr) {
    lines.push(
      "this push removes pr:merge-ready: read every review, bodies included, then set it again",
    );
  }
  if (
    files.some(
      (file) => file.startsWith(".github/workflows/") || file.startsWith(".github/scripts/"),
    )
  ) {
    lines.push(
      "a new or changed check: local counterpart in check:changed, docs, every stack layer, merge queue (merge_group)?",
    );
  }
  if (files.some((file) => file.startsWith("packages/contracts/src/"))) {
    lines.push("contracts changed: every client updated, older clients still decode (wire)?");
  }
  if (files.includes("AGENTS.md")) {
    lines.push(
      "AGENTS.md changed: still inside the agent-context budget, and can an addition be shorter, or a link to docs?",
    );
  } else if (
    files.some((file) => file.startsWith(".agents/skills/") || file.startsWith(".claude/agents/"))
  ) {
    lines.push("agent instructions changed: still inside the agent-context budget?");
  }
  if (
    files.some(
      (file) => file.startsWith(".agents/skills/") || file.startsWith("evals/skill-routing/cases/"),
    )
  ) {
    lines.push(
      "skill or eval case changed: if a description or case did, fresh eval receipt (evals/README.md)?",
    );
  }
  if (code.length > 0 && !docsTouched) {
    lines.push("code changed and no docs touched: is any guidance now inaccurate (docs checked)?");
  }
  return lines.slice(0, MAX_LINES);
};
