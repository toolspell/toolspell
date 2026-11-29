---
name: review-agents-md
description: Audit AGENTS.md for bloat and lost rules, checked by a Fable peer review.
disable-model-invocation: true
---

# Review AGENTS.md

A safety net the maintainer runs from time to time. It checks AGENTS.md against
[Agent context](../../../docs/internals/agent-context.md). A small change or none is the expected
result; there is no byte target.

## Ground rules

- Read-only until the maintainer says go. Keep drafts outside the worktree.
- Project context only, as Agent context describes. Your own personal instructions do not count.
- Every keep, cut, or move follows Agent context. A guard alone never justifies a cut.

## Steps

1. Read Agent context, AGENTS.md, `scripts/agent-context-budget.json`, and
   `git log -p -- AGENTS.md` since the last audit (ask the maintainer if unclear). Lines added
   since then come first, but the whole file is in scope.
2. Before judging a line, check:
   - why it was added (`git log -S'<phrase>' -- AGENTS.md`);
   - whether a guard covers it, where that guard runs, and what its message says (read the rule
     or script, not its name);
   - whether the linked doc or skill really covers it;
   - how T3 Code's AGENTS.md treats that kind of rule (the reference-t3code skill).
3. Classify each candidate: keep, shorten, move (name the home), or cut. A move or cut names, with
   file and line, where the rule survives and what takes an agent there when it needs it.
4. Degradation pass: for every cut, what an agent now does wrong, what catches it, and when.
   Restore what nothing catches in time.
5. Draft the complete file outside the worktree. Measure bytes and lines per section.
6. Ask Fable for a peer review (below), also when the result is no change.
7. Verify each of Fable's claims against the history and the code, then correct the draft.
8. Report and stop: a table per section (bytes before and after, action, why it is safe), what
   Fable changed, and a link to the full draft.
9. Only on the maintainer's go: apply on a branch from `main`, update the budget file in the same
   commit, and run `vp run check:changed`. Open a PR only if asked.

## Fable peer review

Start a fresh, read-only agent on Fable. In Claude Code that is the Agent tool with
`model: "fable"`; a fork ignores the model. If your harness cannot reach Fable, say so and do not
call the result reviewed. Brief it with:

- Its limits: read-only, no edits, commits, paid evals, or dev servers.
- The session to read: in T3 Code, this thread's id and environment id, for `t3_thread_read`
  (loaded through ToolSearch); elsewhere, the maintainer's messages verbatim.
- The original (`git show HEAD:AGENTS.md`), the draft's path, and Agent context as the standard.
- To judge as if personal instructions did not exist.
- Your table as claims to verify, not as conclusions.
- Explicit permission to tell you to stop or change course.
- What to return: a verdict (keep, adjust, or replace); degradations, ranked; overreach and
  invented policy; each coverage claim checked with file and line; bad directions in your
  approach.
