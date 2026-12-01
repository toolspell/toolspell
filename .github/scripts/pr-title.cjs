// PRs are squash merged with the PR title as the commit subject, so the title must be a
// Conventional Commit subject. Run by pr-title.yml with the title in TITLE, the body in BODY and AUTHOR_IS_BOT.
const TYPES = [
  "build",
  "chore",
  "ci",
  "docs",
  "feat",
  "fix",
  "perf",
  "refactor",
  "revert",
  "style",
  "test",
];
const SCOPE = "[a-z0-9][a-z0-9._/-]*";
// Optional scope, or several joined by commas without spaces: `fix(web,desktop): …`.
const SUBJECT = new RegExp(`^(?:${TYPES.join("|")})(?:\\(${SCOPE}(?:,${SCOPE})*\\))?!?: \\S`);

function titleProblem(title) {
  if (SUBJECT.test(title)) return undefined;
  return (
    `"${title}" is not a Conventional Commit subject. Use "type(scope): what changed", such as ` +
    `"fix(web): job list no longer flickers on reconnect". The scope is optional; types: ${TYPES.join(", ")}.`
  );
}

// A change that works on the path tested and is missing on another surface is the commonest defect
// (AGENTS.md "Hit every surface"), so the body says what was checked, or "none needed".
function bodyProblem(body) {
  // Split instead of a comment regex: CodeQL flags regex stripping of `<!--` as incomplete.
  const visible = body
    .split("<!--")
    .map((part, index) => {
      if (index === 0) return part;
      const end = part.indexOf("-->");
      return end === -1 ? "" : part.slice(end + 3);
    })
    .join("")
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[ \t]*$|(?![\s\S]))/gm, "");
  const section = /^##[ \t]+Surfaces[ \t]*\r?\n([\s\S]*?)(?=^#{1,2}[ \t]|(?![\s\S]))/m.exec(
    visible,
  );
  if (section && section[1].trim() !== "") return undefined;
  return (
    'The PR body needs a "## Surfaces" section that says which surfaces you checked (entry points, ' +
    'clients, contracts, scopes, reverse states, docs), or "none needed". The PR template has it.'
  );
}

if (require.main === module) {
  // Bots such as Dependabot open PRs without the template.
  const checkBody = process.env.BODY !== undefined && process.env.AUTHOR_IS_BOT !== "true";
  const problems = [
    titleProblem(process.env.TITLE ?? ""),
    checkBody && bodyProblem(process.env.BODY),
  ];
  for (const problem of problems.filter(Boolean)) {
    console.log(`::error title=PR rules::${problem}`);
    process.exitCode = 1;
  }
}

module.exports = { titleProblem, bodyProblem };
