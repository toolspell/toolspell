# Baseline

Aggregate numbers only: counts and percentages, no quotes, names or machine paths. A new run adds a
column or section here when the maintainer asks, never message text.

## Message funnel, 22.11. to 01.12.2026

485 maintainer messages in 28 sessions. 189 tags on 166 messages (34 % of the messages). Five
Sonnet taggers, one per chunk. The category wording of that run was close to, but not exactly,
[tagger-brief.md](tagger-brief.md): expect a few points of drift from the taggers alone.

| Category               | Count | Share of messages |
| ---------------------- | ----- | ----------------- |
| PROCESS                | 46    | 9,5 %             |
| CORRECTION             | 34    | 7,0 %             |
| SCOPE_DOWN             | 29    | 6,0 %             |
| SCOPE_UP               | 26    | 5,4 %             |
| VERIFY                 | 13    | 2,7 %             |
| REFERENCE              | 11    | 2,3 %             |
| COMMS                  | 9     | 1,9 %             |
| FORGOT                 | 9     | 1,9 %             |
| REPEAT                 | 4     | 0,8 %             |
| PRAISE                 | 3     | 0,6 %             |
| OTHER                  | 3     | 0,6 %             |
| REF_DEVIATION_REJECTED | 2     | 0,4 %             |
| REF_CLONE_REJECTED     | 0     | 0,0 %             |

Messages and tags per day: 22.11. 26, 10; 23.11. 85, 34; 24.11. 50, 12; 25.11. 62, 19;
26.11. 4, 1; 29.11. 104, 55; 30.11. 121, 43; 01.12. 33, 15.

## Usage

| Measure                                    | Alignment night (30.11. to 01.12.2026) | First run after the process changes (01.12. evening)      |
| ------------------------------------------ | -------------------------------------- | --------------------------------------------------------- |
| Main thread calls                          | 554                                    | not measured                                              |
| Main context per call                      | median 462.543, p90 865.582 tokens     | not measured                                              |
| Agent time not on Opus                     | about 1 % (13 of 873 minutes)          | 18 % (26 of 148 minutes)                                  |
| Subagents                                  | 64                                     | not measured                                              |
| Cache-read tokens, all agents              | 1.208 M (almost all Opus)              | 61 M (55 M Opus, 6 M Sonnet)                              |
| Cache-read tokens per implementation agent | 39 M on average (18 agents)            | not comparable                                            |
| Largest single agent                       | 84 M                                   | 19 M                                                      |
| Role files applied their models            | no roles                               | 7 of 7 fixer runs on Sonnet, 6 of 6 reviewer runs on Opus |

Not from the scripts: failed no-model checks on a first push (6 in the night), review-bot threads
per 1.000 added lines (2,5; two fix rounds), and about a third of the weekly limit for a run like
the night.

The usage script may count a little differently from the first run (streamed messages are counted
once, by the line with the most output tokens); treat differences under a few percent as noise.
