# Evals

An eval runs a real model against Toolspell's agent-facing text and scores what the model does. Use
one where a unit test cannot help: model output changes from run to run, and a small wording change
can move it. These rules are adapted from T3 Code's evals (MIT).

| Eval                            | Measures                                                        |
| ------------------------------- | --------------------------------------------------------------- |
| [skill-routing](skill-routing/) | Whether an agent loads the right repository skill for a prompt. |

## Run an eval

1. Run `vp i` at the repository root.
2. Set up model access in the root `.env` (gitignored): see the eval's README. Never print or
   commit a key.
3. Run the eval's script from the root, such as `vp run eval:skills`.

Evals call paid models or use plan allowance, so CI does not run them. CI typechecks this package,
runs the graders' unit tests, and checks the receipts that local runs commit.

## Receipts

A change to text an eval covers must ship with a fresh receipt. The eval writes it; the
`agent-docs` test fails when a receipt is missing, belongs to older text, or shows a case that
passed before and fails now. The receipt holds a content hash, not a commit, so squash merges and
stack rebases keep it valid. When no provider can run, the eval still writes the receipt for the
current text, with every provider skipped, and fails. A maintainer can then set `waived` with the
reason in that receipt; the check only warns. A waiver covers that text only: the next change
needs a new run.

## Rules for cases

- A case reproduces a real bad experience, or guards a real good one. Name its source.
- Add the case before the fix. It must fail on the old text and pass on the new text.
- Prefer to fix the text over loosening a case.
- Add controls, cases where no special behavior is right. They catch a fix that overcorrects.
- Model output varies. Each case runs several samples and fails when half or more of the graded
  samples fail. Errored samples (limits, outages) are left out. Compare runs on the same model.
- No user data in cases. Use made-up repositories and names.

## Add an eval

Copy the shape of the closest eval: a `run.ts` entry point, cases as data, a README that says what
it measures, how to run it and what it costs, and unit tests for its grader. Add a root script and
a row to the table above. Move code to a shared module only once a second eval needs it.
