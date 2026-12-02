# Agent context

AGENTS.md and the skill and role descriptions reach every agent session before any task starts, so
every byte there costs every session. This page decides whether a proposed rule belongs there and,
if not, where it goes instead. A maintainer audits the whole file against it with the manual
[review-agents-md](../../.agents/skills/review-agents-md/SKILL.md) skill.

## What loads, and how growth is approved

- AGENTS.md (CLAUDE.md only imports it), each skill's listed fields (name, description, and
  Claude Code's `when_to_use`), and each Claude Code role file's name and description in
  `.claude/agents`.
- [`scripts/agent-context-budget.json`](../../scripts/agent-context-budget.json) records their
  bytes, and the agent-docs test keeps it equal to what is measured. The `Agent context budget`
  check fails a PR that raises a value or adds a key until a maintainer adds the
  `pr:agent-context-increase` label. Open the PR with it: a run that started without it stays red
  until the label event reruns the check.

## Propose first

Any change to AGENTS.md or a skill or role description starts as a proposal to the maintainer, not
an edit: an addition, a rewrite, a cut, or a removal, including a trim that makes room for an
addition. The proposal names:

- the exact text before and after, the section, and the byte change;
- for a mistake agents have made: the proof (a thread, a PR, a review finding) and an estimate of
  how likely it is to happen again;
- for a costly risk no agent has hit yet: what the risk is, why an agent would run into it, and
  what it would cost, so the maintainer can see which concern it answers;
- for a cut or move: why the text exists and where the rule survives (see below);
- the homes below that were considered, and why none reaches the agent in time.

## Judge with project context only

A session may also load personal instructions: `~/.claude/CLAUDE.md`, `CLAUDE.local.md`,
`~/.codex/AGENTS.md`, or agent memory. They are not the project's. Other contributors, CI, the
review bots, and the [evals](../../evals/README.md) run without them. They cannot be unloaded, so
discount them:

- Never call a project rule redundant because a personal file says the same.
- Never use a personal file's limit or preference as a criterion here. Measure with the project's
  checks.
- Ask whether the proposal reads the same from a fresh clone with an empty home directory.

## Is it a rule at all

A rule earns a place in AGENTS.md only if agents get it wrong without it and nothing already
covers it. Search AGENTS.md, the docs it links, the skills, and the guards' failure messages
first. A restatement of what the code shows or a personal preference goes nowhere; a one-off
trap goes in a code comment or the area's doc, not here.

## Where it goes

Put a rule where the agent stands when it needs it.

| The agent needs it                                   | Home                                                                             |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| Where a pattern can be checked mechanically          | A guard, picked as AGENTS.md's Verifying section says; its message names the fix |
| While working in an area whose doc AGENTS.md links   | That doc in `docs/internals/`                                                    |
| During a multi-step task that has a skill            | The skill's body                                                                 |
| At one spot in the code                              | A short comment there                                                            |
| For setup, commands, CI, or debugging                | `docs/operations/`                                                               |
| Only in review                                       | The doc that owns the area, and the review bot file that repeats it              |
| In most sessions, or before any guard could catch it | AGENTS.md                                                                        |

Two places look like homes and are not: a nested `AGENTS.md` or `CLAUDE.md`, which harnesses load
inconsistently, and `docs/README.md`, which is for people. A line in AGENTS.md's Code Review
Rules section is an AGENTS.md extension like any other, even though it is also Codex's review bot
file.

## A guarded rule in AGENTS.md

A guard catches a mistake after the work is done; prose prevents it. So some guarded rules keep
one AGENTS.md line that states the rule and names the guard, as the Taste section does. Cases so
far: the guard fires late (only in `vp run check:changed` or CI, not the commit hook), its fix is
expensive (a paid eval), or the mistake is a strong model habit. A new guarded rule is proposed
like any other addition. A guard is never by itself a reason to cut an existing line.

## Writing it into AGENTS.md

- Extend an existing bullet before adding one, under the heading where agents look for it.
- One line, with the reason the rule exists. Details go behind a link.
- Update the budget file in the same commit.

## Cutting or moving

- Find why a line exists first: `git log -S'<phrase>' -- AGENTS.md`. Text added in its own commit,
  next to its guard, or kept inline by a recent PR was put there on purpose.
- Keep a rule's reason with the rule.
- A move needs a new home the agent reaches at the same moment. Name it with file and line.
- When in doubt, keep it.
