---
name: own-pr
description: Takes one pull request you own from opened to merged in bounded review rounds, then reports to the thread that started you. Use after opening or taking over a PR; not for reviewing someone else's.
---

# Own a PR

One owner per PR, running as its own top-level thread. The thread that talks with the maintainer
never watches a PR. The rounds are bounded because a ten-line fix once took four.

## Opening

- Open the PR with `Closes #<n>`. Link it to your thread and, in T3 Code, watch it with its PR
  tools (wake-ups instead of polling). When agent context bytes grow, open it with the
  `pr:agent-context-increase` label.
- Switch auto-merge on at once: `gh pr merge <number> --auto --squash`. `pr:merge-ready` is then
  the single act that merges. Never for Dependabot or outside PRs.
- Read an issue's status with `gh api repos/toolspell/toolspell/issues/<n> -q .status.name`; write
  it with `vp run issue:status <n> "In progress"`, only when it still shows Backlog or Todo. A
  merged PR with `Closes #<n>` moves the issue to Done by itself; read it after the merge.

## The rounds

1. **Read every review** of the head commit: threads, review summary bodies and summary comments.
   Wait until CodeRabbit's check is done and Codex has reviewed (or said its limit is reached).
2. **Verify each finding** yourself against the code and the owning doc. A bot can be wrong.
3. **Fix in at most two pushes**, with all fixes collected (one is the aim). Run
   `vp run check:changed` before each.
4. **A finding you decline** gets its reason in its thread. **Everything else left** becomes a
   follow-up issue, not more rounds:
   - Use the `file-issue` skill, as a sub-issue of the fitting parent, with the label
     `issue:agent-follow-up`.
   - Exception: a real bug this PR adds is fixed before merge, in one more push. If the review of
     that push finds another, stop and report to the thread that started you instead.
   - A finding beyond the PR's scope that you doubt: also a follow-up, named in the report.
5. **Answer and resolve every thread**, each finding in its own thread, as
   [GitHub workflows](../../../docs/operations/development.md#github-workflows) says.
6. **Merge.** Once every review is read and answered, add `pr:merge-ready`.
   With auto-merge on, the queue does the rest. Otherwise enqueue it yourself with GraphQL
   (`gh pr merge` failed for earlier owners):

   ```sh
   gh api graphql -f id="$(gh pr view <n> --json id -q .id)" \
     -f query='mutation($id: ID!) { enqueuePullRequest(input: {pullRequestId: $id}) { mergeQueueEntry { id } } }'
   ```

   Every push removes the label, so add it only after the last push, once `Merge ready` shows
   pending for the new head.

7. **Report once** to the thread that started you, then stop (see below).

## Review bots

- CodeRabbit re-reviews only on request. Ask once (`@coderabbitai review`), on the final head, when
  a fix push changed behavior or its latest verdict still requests changes (that blocks
  `Merge ready` until it reviews again).
- Never request `@codex review` or `@claude review`.
- Never dismiss a review or post `@coderabbitai approve`; that is the maintainer's.

## The report

One message, complete:

- PR URL and merge commit.
- Tokens by model (see below), and for a port issue the T3 Code files its reviewer read.
- Follow-up issues filed, agent-context budget bytes added, and the issue's status after the merge.
- Anything parked for the maintainer: a new `AGENTS.md` rule, budget growth beyond the issue, a
  weakening against T3 Code, a product decision.

### Tokens by model

T3 Code's thread tools return no token counts. Claude Code transcripts do, per message and model,
for the session and its subagents. Run from your worktree, after the merge:

```sh
node scripts/retro/cli.ts usage --dir "$PWD" --from <day started> --to <day ended> --out <temp dir outside the worktree>
```

It prints the calls and cache reads of every main session in the folder, plus a table of subagents
by model (agents, output, cache read, minutes). Your own session ran on the model you are; name it.
The range is by whole day, so other sessions of that folder inflate it; say so when they did. Work
in other worktrees or in Codex is not counted. A split you cannot read is reported as unknown,
never guessed.

## Stop

- Two failed attempts at one problem: stop and report.
- Past the token limit your starter gave you: stop and report.
- Unwatch the PR before you stop.
