---
name: orchestrate-work
description: Plan and run larger work through role subagents, with phases in fresh children, state in plan files, bounded review rounds and a left-behind pass. Use when planning, running or estimating the usage of multi-step or multi-agent work, such as a plan with several checkbox groups, parallel lanes or an overnight run; not for a single edit or lookup.
---

# Orchestrate larger work

For work with several steps, phases or agents. The maintainer steers through short summaries
they can see (cut lists, deviations, estimates, decisions), not by reading code. Keep those
visible in your replies; keep everything else in plan files.

## Plan files hold the state

- Write the plan outside the worktree (AGENTS.md "Plans and work artifacts"), by default in the
  project's main checkout under `.plans/<topic>/` (gitignored there; if not, add it to
  `.git/info/exclude`; it is not part of any PR), and pass children its absolute path. It holds the goal, decisions with
  their reasons, one checkbox group per unit of work, and what each child reported.
- Your own gap: a planning Opus skips consistency and left-behind checks. When you write the plan,
  add a step that checks it against the docs and the code it names; when you close a phase, check
  what the phase made stale before you tick it.
- Run each phase in a child with a fresh context. Pass the plan's path, not a retelling; the child
  reads it first.
- Update the plan when a child hands back, before you start the next one. After a compaction, read
  the plan again before you act.

## Compaction

- List the run's plan files or folders in `.plans/active` of your own checkout (gitignored), one
  path per line, absolute or relative to the checkout. After each compaction a Claude Code
  `SessionStart` hook ([compact-reminder.ts](../../../scripts/compact-reminder.ts)) tells you to
  read them again; without that file it stays quiet. Delete the file when the run ends. Codex gets
  no reminder: re-read the plan yourself.
- A top-level session compacts by default at about 967K tokens on Opus 5.5 (1M window). Lower it
  for one launch with `claude --autocompact 400k`, per model with `/autocompact 400k`, or with
  `autoCompactWindow` in a settings file (at least 100K; `CLAUDE_CODE_AUTO_COMPACT_WINDOW` beats
  all three). A role file sets `autoCompactWindow` only for its subagent, as `builder.md` does.

## Roles

Role files in `.claude/agents/` fix model, effort, tools and turn limits. Start a child by its role
name and never pass a `model` parameter: it overrides the role file. A role file loads only in a
session started after it exists; in an older session, start a fresh one. The role files are Claude
Code subagents; Codex has none, so a Codex session keeps the same split by choosing each child's
model and limits itself. A lane started through T3 Code's `delegate_task` is a fresh session; it
starts its own builders by role name, so the role limits apply there too.

| Role     | Use it for                                                           |
| -------- | -------------------------------------------------------------------- |
| runner   | a prepared script or command; never for judging                      |
| scout    | the brief for one checkbox group: files, tests, T3 Code counterparts |
| fixer    | bounded work                                                         |
| builder  | one checkbox group, after the scout's brief                          |
| reviewer | a fresh review of a diff                                             |

Work is bounded when all four hold: the brief names the files or the finding, a command proves it
done, no design decision is open, and the context it needs is small. Otherwise it goes to a
builder. Do not default to a builder for bounded work.

## A phase, step by step

When the maintainer asks only for a plan or an estimate, deliver it and stop; start scouts and
builders only once they ask for the work.

1. A scout writes the brief for one checkbox group. Save it next to the plan and pass its path
   on.
2. One builder per checkbox group, with the paths of the brief and the plan. Never two groups in one
   builder.
3. Bounded leftovers go to fixers.
   When a task names an issue, its child sets it to "In progress" first:
   `vp run issue:status <number> "In progress"`.
4. A reviewer reviews the diff (see Reviews). Run the left-behind check of "Last step"
   below, scoped to what the group changed, before you tick the group. Work adopted from T3 Code also gets the gap check
   of the reference-t3code skill.
5. You integrate, verify as AGENTS.md "Verifying" says, and tick the group in the plan.
6. Before you report to the maintainer, run `vp run report:weakenings <plan folder>` (briefs and
   child reports belong there) and put its "possible weakenings" block in the report. A hit is only
   a candidate: check it against T3 Code.

## Escalation

- Stop-loss for every role: after two failed attempts at the same problem a child stops and
  reports. A fixer's problem goes to a builder; never retry the same role.
- When a builder fails twice too, or the work is security design or a very complex plan, propose a
  Fable consult to the maintainer: the question, what was tried, why Opus is not enough. Fable has
  no role file and is never started without the maintainer's OK. Without an answer, stop that
  lane and report.

## Reviews

- Give the reviewer the diff, the plan section and the owning docs (AGENTS.md "Code Review Rules"),
  not your conclusions. A GPT-6.2 Sol review through T3 Code's `delegate_task` replaces it only
  when the maintainer says their quota allows.
- One fix round per review: collect the findings that hold, fix them, push once. A second round
  only when the change touches auth, stored formats or the wire protocol.
- Findings beyond the task follow AGENTS.md "Pull requests". Bot reviews follow
  [GitHub workflows](../../../docs/operations/development.md#github-workflows).
- The thread that talks with the maintainer never watches a PR: a run gets its own orchestrator,
  and each PR its own owner, who follows [own-pr](../own-pr/SKILL.md).

## Facts about external tools

Before you assert how an external tool behaves (Claude Code, Codex, T3 Code, GitHub, CodeRabbit, a
library), check its current docs or ask the tool itself; memory goes stale. When the maintainer
states how a tool behaves from their own use, that wins: build on it, and verify only what the
task depends on.

## Estimate before a large run

Before a run with more than a few children, post an estimate so the maintainer can decide how
much runs at once: children per role, and the share of the weekly limit, measured against the T3
alignment night (2026-11-30 to 2026-12-01):

- 10 stacked PRs, 64 subagents, 873 agent minutes: about a third of the weekly limit.
- 58 of the subagents ran on Opus, and Opus carried 99% of the cost. An Opus implementation agent
  made 150 to 240 calls and read 39M cached tokens on average; the 4 Sonnet agents cost under 1%
  together.

Then run at most two lanes in parallel, each in its own worktree (T3 Code's `delegate_task` with
`isolation: "worktree"`), never sharing a checkout; integrate them before the review. T3 Code pauses and resumes on a usage limit by itself; do
not build a quota probe.

## Last step: the left-behind pass

Every larger task ends with a fresh reviewer that checks the plan files, the issues and PRs it
touched, and the docs for statements the final decisions made stale: unticked boxes that are done,
open issues that are solved, docs that describe the old way. Fix what it finds, then report done.
