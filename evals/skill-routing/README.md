# Skill routing

An agent sees only each skill's name and description (and Claude Code's `when_to_use`) before it
decides to load one. This eval checks that decision for every skill in `.agents/skills` an agent
may load on its own: each case is a prompt and the skill an agent should load, or none for a
control. Claude models run in Claude Code, GPT models in Codex, each on the harness's latest model
unless set otherwise.

## Run

```sh
vp run eval:skills                      # skills whose receipt is out of date
vp run eval:skills --skill gh-stack     # one skill
vp run eval:skills --all --provider codex
vp run eval:skills --personal           # also with your own instructions, local only
vp run eval:skills optimize gh-stack    # look for a shorter description
```

Flags: `--skill <id>` (repeatable), `--all`, `--provider claude|codex` (repeatable),
`--samples <n>` (default 3), `--personal`, and for `optimize`, `--variants <n>` (default 4).

The run prints a table per case, writes `receipts.json` (except `--personal` and `optimize`), and
prints a summary for the PR description. Commit the receipt with the change.

## Model access

Put these in the root `.env`. A provider without access is skipped with a warning; at least one
must run.

| Variable                                                                  | Use                                                             |
| ------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `TOOLSPELL_EVAL_CODEX_PROXY_URL`, `TOOLSPELL_EVAL_CODEX_PROXY_KEY`        | Codex through an OpenAI-compatible proxy that takes `X-Api-Key` |
| `TOOLSPELL_EVAL_CODEX_API_KEY`                                            | Codex with an OpenAI API key instead                            |
| `TOOLSPELL_EVAL_CLAUDE_BASE_URL`, `TOOLSPELL_EVAL_CLAUDE_TOKEN`           | Optional; otherwise Claude Code uses your usual setup           |
| `TOOLSPELL_EVAL_CLAUDE_MODEL`, `TOOLSPELL_EVAL_CODEX_MODEL`               | Optional; default `opus` and Codex's own default                |
| `TOOLSPELL_EVAL_CLAUDE_SCREEN_MODEL`, `TOOLSPELL_EVAL_CODEX_SCREEN_MODEL` | `optimize` screening; default `haiku`, and no Codex screening   |
| `TOOLSPELL_EVAL_MAX_COST_USD`                                             | Cost ceiling per Claude run at list price; default 10           |

Codex never reuses your ChatGPT login: its key comes from the environment and only the variable's
name is passed on.

## Isolation

- Each run lives in `.toolspell/eval-runs/<branch>-<pid>/` and is deleted when it ends. The next
  run removes a directory whose process is gone.
- Claude: `claude plugin eval` runs each sample in a fresh session with a temporary home, so your
  `CLAUDE.md` never loads. The repository's AGENTS.md is appended to the system prompt. The skills
  load as a plugin and are listed as `toolspell-skills:<skill>`; real sessions list them bare.
- Codex: `codex exec` runs in a repository copy that holds only AGENTS.md and the skills, with
  empty `HOME` and `CODEX_HOME`, a read-only sandbox, no approvals and no web search. A preflight
  with `codex debug prompt-input` checks the skills are listed.
- Both stop right after the decision. Codex has no skill-load event, so loading counts when the
  agent opens the skill's SKILL.md; four commands without one count as no skill.
- The eval stops when an `AGENTS.override.md` exists, which would replace the instructions.

`--personal` adds `~/.claude/CLAUDE.md` and `CLAUDE.local.md` for Claude and `~/.codex/AGENTS.md`
for Codex, prints which cases your instructions change, and records nothing.

## Optimize

`optimize <skill>` has Claude write shorter descriptions, screens them shortest first on small
models with the non-holdout cases, and confirms the first one that loses no case on the default
models with every case. It prints a suggestion and never edits a skill. A third-party skill (one
with `metadata.github-repo`) keeps its suggestion in `.agents/skill-overlays/<skill>.json`, which
`vp run fix:agent-docs` reapplies after `gh skill update`.

## Add a case

Add an entry to `cases/<skill>.json`: `id`, `prompt`, `expect` (the skill, or `null`), `source`,
and `holdout: true` for a case `optimize` must not see. Every skill an agent may load on its own
needs a positive case, a control and a holdout; a manual skill (`disable-model-invocation: true`)
has no cases. Run `vp run eval:skills --skill <skill>` and commit the receipt.

## Cost

A full run (17 cases, 3 samples, both providers) took about 4 minutes on 2026-11-29. Each sample
stops after the decision, so it costs a few cents at list price on Opus; through a subscription it
uses plan allowance.
