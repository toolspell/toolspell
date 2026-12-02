---
name: file-issue
description: Files a GitHub issue in Toolspell with the right template, title, labels and fields. Use when opening an issue, not to comment on or edit one.
---

# File an issue

Humans and agents file issues the same way: through one of the
[issue forms](../../../.github/ISSUE_TEMPLATE). This skill adds what a form cannot ask of an agent.

## Pick the template

| Template                                                                   | Type    | For                                                                 |
| -------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------- |
| [bug_report.yml](../../../.github/ISSUE_TEMPLATE/bug_report.yml)           | Bug     | Broken behavior, regressions, crashes, reliability                  |
| [feature_request.yml](../../../.github/ISSUE_TEMPLATE/feature_request.yml) | Feature | A new capability or a change to how the product behaves             |
| [docs.yml](../../../.github/ISSUE_TEMPLATE/docs.yml)                       | Docs    | Documentation that is wrong, missing or unclear                     |
| [chore.yml](../../../.github/ISSUE_TEMPLATE/chore.yml)                     | Chore   | Tooling, CI, dependencies or cleanup that changes nothing users see |

Search open and closed issues first. One problem per issue. Security vulnerabilities never go in a
public issue: follow [SECURITY.md](../../../SECURITY.md).

## Title

Like a conventional commit: `type(scope): summary`, such as
`fix(web): job list flickers on reconnect`. Types: `fix` for a bug, `feat` for a feature, `docs`,
`chore`. The scope is the area, such as `web`, `server`, `desktop`, `contracts`, `github` or
`agents`; [pr-title.cjs](../../../.github/scripts/pr-title.cjs) holds the format. The summary is
lowercase, plain and says the problem or the outcome.

## Body

Use the template's sections as `##` headings, in its order, and answer what each asks. Plain, short
sentences; lists over prose. Link files, PRs and issues instead of pasting them. No real user data,
tokens or pairing links.

## Labels and type

Set the template's issue type and add `issue:triage:needed`. When you file a follow-up from your
own session instead of widening it, also add `issue:agent-follow-up`. Add no other triage label: accepting,
snoozing and keeping open are maintainer decisions. `gh issue create` cannot set the type; set it
with `gh api` on the issue (`-f type=<Type>`) after creating it.

## Issue fields

Set the fields you can judge from what you know, through the GraphQL `setIssueFieldValue`
mutation. Read the field and option ids from `organization(login: "toolspell") { issueFields }`.

- **Effort**: xs to xxl, how hard and large the implementation is.
- **Value**: where the main value lands (User experience, Product, Technical quality, Security,
  Human processes, Agent processes, Cost & speed).
- **Watch out**: `Yes` only when something specific needs extra care, and say what in the body.
  Otherwise leave it empty.
- **Priority**: leave it to the maintainer.
