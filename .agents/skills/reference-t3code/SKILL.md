---
name: reference-t3code
description: Adopt the solutions of T3 Code, the battle-proven app Toolspell grew from, before designing or structuring something it has likely solved. Use for architecture, Effect services, layers and errors, repo and package structure, the Electron desktop shell and server supervision, platform quirks (macOS, Windows, Linux), pairing and auth, connections and reconnects, CI and release tooling, packaging, and agent tooling.
---

# Reference: T3 Code

T3 Code is the battle-proven app Toolspell grew from, and its architecture is the role model.
Adopt its solutions. Toolspell starts with fewer features, never with weaker solutions.

## Get the source

- Fetch it into the gitignored `.reference-apps/t3code` with `vp run sync:repos --app t3code`. A
  worktree copies the main checkout's copy when it is at the same commit; otherwise this downloads
  a sparse checkout of the pinned commit.
- Or read it on GitHub at the pinned commit: `https://github.com/pingdotgg/t3code/tree/<commit>`,
  with the commit from the `t3code` entry in `scripts/sync-repos.ts`.
- To move to a newer T3 Code, re-pin that commit in `scripts/sync-repos.ts`.

## How to use it

1. Start at its `docs/internals` and the files they link, then read the code and its tests. The
   tests record the edge cases it learned the hard way. Port from T3's code, not from a summary of
   it: a brief or an agent's description loses exactly those edge cases.
2. Adopt its architecture, structure, patterns and tooling as they are: services and layers,
   package and folder layout, error and test patterns, CI and dev tooling.
3. Leave out features Toolspell does not have yet (providers, terminal, git, preview, SSH, WSL,
   relay, updates, i18n, mobile). When the subject of a T3 solution does not exist in Toolspell
   yet, adopt the solution together with the feature that needs it, and keep the slots T3 leaves
   (optional fields, credential kinds) so that feature drops in later.
4. Never choose a lesser solution because Toolspell is small today. Improve on T3 only for one of
   these triggers, and name it in a comment where the code lives and in the PR:
   - T3 pins an older major version of a dependency than we use;
   - T3 changed the ported file after our pinned commit;
   - the ported code meets a deprecation, lint or type error against our newer dependencies;
   - a bug or gap in T3 you can show, or a review finding that holds on its merits;
   - our platform floor (Electron, Node) allows a newer standard API.
5. T3 has bugs too. Check adapted code against Toolspell's rules and fix it instead of copying the
   flaw.
6. Never copy its names (`t3`, `T3CODE_*`, `@t3tools`). Credit every adapted file in its header:
   `Adapted from T3 Code (MIT).` plus the T3 path.

## Before an area counts as done

One fresh agent (the reviewer role) compares the ported area with T3's code at the pinned commit
(not with the plan or the PR) and reports every difference in three kinds, each in a short list of
its own:

- **Left out:** a feature Toolspell does not have yet.
- **Improved:** what T3 does, what we do, and the trigger above that justifies it.
- **Weakened:** anything less strong than T3. It needs the maintainer's OK, or it gets fixed.

Renames and other neutral adaptations this skill requires belong in none of the lists. Put the
three lists in the PR body. "Nothing" is a valid entry; a missing list is not.
