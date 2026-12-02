# Brief for the tagging agents

One Sonnet agent per chunk file from `cli.ts extract`. Give them this text and the chunk's path.
Do not give them a decision list or any hypothesis.

## Task

Classify messages a software maintainer typed to coding agents. Read the chunk file in parts if it
is long. Each entry has an id, a local time, the thread title, "AGENT JUST BEFORE" (an excerpt of
the agent's last message) and "MAINTAINER". Lines starting with `ON "..."` are comments on a quoted
piece of the agent's message.

Tag only messages in which the maintainer reacts to how the agent worked or what it delivered.
Plain requests, answers and neutral go-aheads get no tag. At most two tags per message.

## Output

Your whole reply is JSON Lines and nothing else, one object per tag:

`{"id","cat","quote","before","topic"}`

- `id`: the message id, such as `M0042`.
- `cat`: one category from the list below.
- `quote`: verbatim from the maintainer's message, at most 200 characters.
- `before`: what the agent just did, at most 120 characters.
- `topic`: at most 8 words.

## Categories

| Category               | The maintainer's message...                                                           |
| ---------------------- | ------------------------------------------------------------------------------------- |
| CORRECTION             | says the agent misread, misstated or got something wrong                              |
| SCOPE_UP               | asks for more than the agent did or planned                                           |
| SCOPE_DOWN             | says the agent did more than asked or over-built                                      |
| REFERENCE              | tells the agent to check how an existing product or source does it                    |
| REF_CLONE_REJECTED     | rejects copying that reference's flaws                                                |
| REF_DEVIATION_REJECTED | rejects a deliberate deviation from that reference                                    |
| REPEAT                 | repeats an instruction the agent had already been given                               |
| FORGOT                 | points out something not updated after a decision changed (plans, issues, docs)       |
| PROCESS                | steers how to work: when to wait or act, delegation, review and CI loops              |
| COMMS                  | asks for a different way of explaining or reporting                                   |
| VERIFY                 | doubts a claim, or says a claimed result was not true                                 |
| PRAISE                 | says the agent did well                                                               |
| OTHER                  | reacts to the agent's work in a way no category covers (use at most 3 times per file) |
