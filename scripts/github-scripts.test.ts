// The helpers in .github/scripts run inside actions/github-script, where a mistake closes the
// wrong PR or labels the wrong author. Their decisions are tested here, without GitHub.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { readLabels, sync } from "../.github/scripts/labels.cjs";
import {
  MERGE_READY_LABEL,
  PR_TRIAGE_LABEL,
  STATUS_CONTEXT,
  refusal,
  run as setMergeReady,
} from "../.github/scripts/merge-ready.cjs";
import {
  CLOSING_LABEL,
  KEEP_OPEN_LABEL,
  REBASE_LABEL,
  decide,
  otherOpenPullRequests,
} from "../.github/scripts/pr-limits.cjs";
import {
  SIZES,
  countTestDelta,
  effectiveLines,
  render,
  sizeLabel,
  sumNumstat,
} from "../.github/scripts/pr-size.cjs";
import { bodyProblem, titleProblem } from "../.github/scripts/pr-title.cjs";
import { QUICK_WIN_LABEL, SNOOZED_LABEL, isQuickWin } from "../.github/scripts/quick-win.cjs";
import { TRIAGE_LABEL, run as wakeSnoozed } from "../.github/scripts/snooze.cjs";
import {
  LABELS,
  closesOnOpen,
  labelFor,
  parseVouchList,
  trustOf,
} from "../.github/scripts/vouch.cjs";

const root = NodePath.dirname(import.meta.dirname);
const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
const context = { repo: { owner: "toolspell", repo: "toolspell" } };

describe("labels.json", () => {
  it("defines every label the scripts, templates, workflows and docs name, once each", () => {
    const labels = readLabels() as ReadonlyArray<{
      name: string;
      from?: string;
      color: string;
      description: string;
    }>;
    const defined = labels.map((label) => label.name);
    expect(new Set(defined).size).toBe(defined.length);
    for (const label of labels) {
      expect(label.name).toMatch(/^(?:issue|pr|vouch):[a-z0-9:-]+$/);
      expect(defined).not.toContain(label.from);
      expect(label.color).toMatch(/^[0-9a-f]{6}$/);
      // GitHub rejects longer descriptions.
      expect(label.description.length).toBeLessThanOrEqual(100);
    }

    const templates = NodeFS.readdirSync(NodePath.join(root, ".github/ISSUE_TEMPLATE"))
      .filter((file) => file !== "config.yml")
      .flatMap((file) => {
        const block = /^labels:\n((?:\s+- .+\n)+)/m.exec(read(`.github/ISSUE_TEMPLATE/${file}`));
        return [...(block?.[1] ?? "").matchAll(/- (.+)/g)].map((match) => match[1]!.trim());
      });
    const stale = [
      ...read(".github/workflows/stale.yml").matchAll(
        /(?:exempt-issue-labels|stale-issue-label|close-issue-label): (.+)/g,
      ),
    ].flatMap((m) => m[1]!.split(","));
    const onlyStale = /only-issue-labels: (.+)/.exec(read(".github/workflows/stale.yml"))?.[1];
    const budget = /labels\.\*\.name, '([\w:-]+)'\)/.exec(
      read(".github/workflows/agent-context-budget.yml"),
    );
    const dependabot = [
      ...read(".github/dependabot.yml").matchAll(/^\s+labels: (\[.*\])$/gm),
    ].flatMap((m) => JSON.parse(m[1]!) as ReadonlyArray<string>);
    const docFiles = [
      "CONTRIBUTING.md",
      ".agents/skills/contribution-triage/SKILL.md",
      ".agents/skills/file-issue/SKILL.md",
      "docs/internals/agent-context.md",
      "docs/operations/development.md",
    ];
    const docs = docFiles.flatMap((file) =>
      [...read(file).matchAll(/`((?:vouch|issue|pr):[\w:-]+)`/g)].map((m) => m[1]!),
    );
    const renamed = labels.flatMap((label) => (label.from ? [`\`${label.from}\``] : []));
    expect(docFiles.flatMap((file) => renamed.filter((name) => read(file).includes(name)))).toEqual(
      [],
    );
    const applied = [
      ...Object.values(LABELS),
      CLOSING_LABEL,
      KEEP_OPEN_LABEL,
      REBASE_LABEL,
      ...SIZES.map((size) => size.label),
      MERGE_READY_LABEL,
      PR_TRIAGE_LABEL,
      QUICK_WIN_LABEL,
      SNOOZED_LABEL,
      TRIAGE_LABEL,
      ...templates,
      ...stale,
      onlyStale,
      budget?.[1],
      ...dependabot,
      ...docs,
    ];
    expect(templates).toContain("issue:triage:needed");
    expect(stale).toEqual([
      "issue:triage:accepted",
      "issue:triage:keep-open",
      "issue:triage:snoozed",
      "issue:triage:stale",
      "issue:auto-closed",
    ]);
    expect(onlyStale).toBe("issue:needs-more-info");
    expect(budget?.[1]).toBe("pr:agent-context-increase");
    expect(dependabot).toContain("pr:dependencies");
    expect(dependabot).toContain(PR_TRIAGE_LABEL);
    expect(applied.filter((name) => !defined.includes(name!))).toEqual([]);
  });
});

describe("label sync", () => {
  type Label = { id: number; name: string; color: string; description: string };
  // GitHub matches label names case-insensitively.
  const fakeGitHub = (initial: ReadonlyArray<Omit<Label, "id">>) => {
    const store = new Map(
      initial.map((label, id) => [label.name.toLowerCase(), { ...label, id }] as const),
    );
    let nextId = initial.length;
    const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });
    const find = (name: string) => store.get(name.toLowerCase());
    const github = {
      rest: {
        issues: {
          getLabel: async ({ name }: { name: string }) => {
            const label = find(name);
            if (!label) throw notFound();
            return { data: label };
          },
          createLabel: async (label: Omit<Label, "id">) => {
            store.set(label.name.toLowerCase(), { ...label, id: nextId++ });
          },
          updateLabel: async ({ name, new_name, ...rest }: Label & { new_name: string }) => {
            const label = find(name);
            if (!label) throw notFound();
            store.delete(name.toLowerCase());
            store.set(new_name.toLowerCase(), { ...label, ...rest, name: new_name });
          },
          deleteLabel: async ({ name }: { name: string }) => {
            if (!store.delete(name.toLowerCase())) throw notFound();
          },
        },
      },
    };
    const names = () =>
      [...store.values()].map((label) => `${label.id}:${label.name}:${label.color}`).sort();
    return { github, names };
  };
  const core = { info: () => {} };
  const run = (github: object, labels: ReadonlyArray<object>) =>
    sync({ github, context, core, labels });

  it("renames in place, so the label stays on issues and PRs, and leaves unknown labels alone", async () => {
    const { github, names } = fakeGitHub([
      { name: "size:XS", color: "0e8a16", description: "old" },
      { name: "bug", color: "d73a4a", description: "GitHub default" },
    ]);
    await run(github, [
      { name: "pr:size:xs", from: "size:XS", color: "1a7f37", description: "new" },
      { name: "pr:fast-lane", color: "d93f0b", description: "new" },
    ]);
    expect(names()).toEqual(["0:pr:size:xs:1a7f37", "1:bug:d73a4a", "2:pr:fast-lane:d93f0b"]);
  });

  it("deletes the old label when the new name already exists", async () => {
    const { github, names } = fakeGitHub([
      { name: "size:XS", color: "0e8a16", description: "old" },
      { name: "pr:size:xs", color: "ededed", description: "" },
    ]);
    await run(github, [
      { name: "pr:size:xs", from: "size:XS", color: "1a7f37", description: "new" },
    ]);
    expect(names()).toEqual(["1:pr:size:xs:1a7f37"]);
  });

  it("finishes a rename that already ran, and fixes a case-only rename without deleting", async () => {
    const { github, names } = fakeGitHub([
      { name: "pr:size:xs", color: "1a7f37", description: "new" },
      { name: "Docs", color: "0075ca", description: "d" },
    ]);
    await run(github, [
      { name: "pr:size:xs", from: "size:XS", color: "1a7f37", description: "new" },
      { name: "docs", from: "Docs", color: "0075ca", description: "d" },
    ]);
    expect(names()).toEqual(["0:pr:size:xs:1a7f37", "1:docs:0075ca"]);
  });
});

describe("vouch", () => {
  it("parses vouched and denounced logins case-insensitively and skips comments", () => {
    const list = parseVouchList(
      "# header\n\ngithub:Alice\n-github:Mallory Filed 200 automated issues\n  github:bob-2  \n",
    );
    expect([...list.vouched]).toEqual(["alice", "bob-2"]);
    expect([...list.denounced]).toEqual(["mallory"]);
    expect(parseVouchList("# no entries yet\n").vouched.size).toBe(0);
  });

  it.each(["alice", "gitlab:alice", "github:-alice", "github:"])(
    "fails closed on the malformed line %j",
    (line) => {
      expect(() => parseVouchList(`github:bob\n${line}\n`)).toThrow(/malformed/);
    },
  );

  it("refuses a login listed both ways", () => {
    expect(() => parseVouchList("github:alice\n-github:ALICE spam\n")).toThrow(/both/);
  });

  const github = (permission: string | number) => ({
    rest: {
      repos: {
        getCollaboratorPermissionLevel: async () => {
          if (typeof permission === "number")
            throw Object.assign(new Error("http"), { status: permission });
          return { data: { permission } };
        },
      },
    },
  });
  const list = parseVouchList("github:vouched\n-github:denounced spam\n");

  it.each([
    { login: "dependabot[bot]", type: "Bot", permission: "none", trust: "bot" },
    { login: "denounced", type: "User", permission: "write", trust: "collaborator" },
    { login: "someone", type: "User", permission: "maintain", trust: "collaborator" },
    { login: "someone", type: "User", permission: "admin", trust: "collaborator" },
    { login: "Denounced", type: "User", permission: "read", trust: "denounced" },
    { login: "vouched", type: "User", permission: "triage", trust: "vouched" },
    { login: "someone", type: "User", permission: "read", trust: "unvouched" },
    { login: "ghost", type: "User", permission: 404, trust: "unvouched" },
  ])(
    "reads $login with $permission access as $trust",
    async ({ login, type, permission, trust }) => {
      const user = { login, type };
      expect(await trustOf({ github: github(permission), context, list, user })).toBe(trust);
    },
  );

  it("stops instead of guessing when the permission lookup fails", async () => {
    const user = { login: "someone", type: "User" };
    await expect(trustOf({ github: github(502), context, list, user })).rejects.toThrow();
  });

  it("labels every PR but only trusted or denounced issue authors", () => {
    expect(labelFor("unvouched", true)).toBe("vouch:unvouched");
    expect(labelFor("unvouched", false)).toBeUndefined();
    expect(labelFor("collaborator", false)).toBe("vouch:trusted");
    expect(labelFor("bot", true)).toBe("vouch:trusted");
    expect(labelFor("denounced", false)).toBe("vouch:denounced");
  });

  it("closes only what was just opened, or reopened by its author", () => {
    const item = { user: { login: "Mallory" } };
    const event = (eventName: string, action: string, sender = "mallory") => ({
      ...context,
      eventName,
      payload: { action, sender: { login: sender } },
    });
    expect(closesOnOpen(event("issues", "opened"), item)).toBe(true);
    expect(closesOnOpen(event("pull_request_target", "reopened"), item)).toBe(true);
    expect(closesOnOpen(event("issues", "reopened", "maintainer"), item)).toBe(false);
    expect(closesOnOpen(event("pull_request_target", "synchronize"), item)).toBe(false);
    expect(closesOnOpen(event("push", "opened"), item)).toBe(false);
  });
});

describe("pr-limits", () => {
  const now = Date.parse("2026-11-22T12:00:00Z");
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const pr = (options: {
    labels: ReadonlyArray<string>;
    mergeable?: string;
    updated: number;
    labeled?: number;
  }) => ({
    mergeable: options.mergeable ?? "MERGEABLE",
    updatedAt: hoursAgo(options.updated),
    labels: { nodes: options.labels.map((name) => ({ name })) },
    timelineItems: {
      nodes:
        options.labeled === undefined
          ? []
          : [{ createdAt: hoursAgo(options.labeled), label: { name: CLOSING_LABEL } }],
    },
  });
  const unvouched = LABELS.unvouched;

  it.each([
    {
      name: "keep-open wins",
      pr: pr({ labels: [KEEP_OPEN_LABEL, CLOSING_LABEL], updated: 100 }),
      action: "skip",
    },
    {
      name: "notice without a label event",
      pr: pr({ labels: [CLOSING_LABEL], updated: 100 }),
      action: "unknown-notice",
    },
    {
      name: "activity after the notice",
      pr: pr({ labels: [CLOSING_LABEL], updated: 10, labeled: 80 }),
      action: "clear-notice",
    },
    {
      name: "notice younger than 72 hours",
      pr: pr({ labels: [CLOSING_LABEL], updated: 71, labeled: 71 }),
      action: "skip",
    },
    {
      name: "notice 72 hours old",
      pr: pr({ labels: [CLOSING_LABEL], updated: 72, labeled: 72 }),
      action: "close-notice",
    },
    {
      name: "unvouched conflict",
      pr: pr({ labels: [unvouched], mergeable: "CONFLICTING", updated: 1 }),
      action: "request-rebase",
    },
    {
      name: "trusted conflict",
      pr: pr({ labels: [LABELS.trusted], mergeable: "CONFLICTING", updated: 1 }),
      action: "skip",
    },
    {
      name: "rebased",
      pr: pr({ labels: [unvouched, REBASE_LABEL], updated: 1 }),
      action: "clear-rebase",
    },
    {
      name: "vouched since the request",
      pr: pr({ labels: [REBASE_LABEL], mergeable: "CONFLICTING", updated: 200 }),
      action: "clear-rebase",
    },
    {
      name: "idle 7 days in conflict",
      pr: pr({ labels: [unvouched, REBASE_LABEL], mergeable: "CONFLICTING", updated: 168 }),
      action: "close-conflict",
    },
    {
      name: "idle 6 days in conflict",
      pr: pr({ labels: [unvouched, REBASE_LABEL], mergeable: "CONFLICTING", updated: 144 }),
      action: "skip",
    },
    {
      name: "mergeability unknown",
      pr: pr({ labels: [unvouched, REBASE_LABEL], mergeable: "UNKNOWN", updated: 200 }),
      action: "skip",
    },
  ])("$name: $action", ({ pr, action }) => {
    expect(decide(pr, now)).toBe(action);
  });

  it("counts only older PRs against a new one, and every other PR against a reopened one", () => {
    expect(otherOpenPullRequests([3, 5, 7, 9], { number: 7 }, false)).toEqual([3, 5]);
    expect(otherOpenPullRequests([3, 5, 7, 9], { number: 7 }, true)).toEqual([3, 5, 9]);
  });
});

describe("pr-size", () => {
  it.each([
    [0, "pr:size:xs"],
    [9, "pr:size:xs"],
    [10, "pr:size:s"],
    [99, "pr:size:m"],
    [100, "pr:size:l"],
    [999, "pr:size:xl"],
    [1000, "pr:size:xxl"],
  ])("labels %i effective lines %s", (lines, label) => {
    expect(sizeLabel(lines)).toBe(label);
  });

  it("sums numstat with binary files as zero, and sizes test-only PRs by their tests", () => {
    expect(sumNumstat("3\t2\ta.ts\n-\t-\tlogo.png\n10\t0\tb.ts\n")).toBe(15);
    expect(effectiveLines(120, 20)).toBe(20);
    expect(effectiveLines(120, 0)).toBe(120);
  });

  const diff = `diff --git a/apps/web/src/Panel.browser.test.tsx b/apps/web/src/Panel.browser.test.tsx
new file mode 100644
--- /dev/null
+++ b/apps/web/src/Panel.browser.test.tsx
@@ -0,0 +1,4 @@
+it("opens", async () => {});
+  it.each<{ n: number }>([{ n: 1 }])("renders $n", async () => {});
+// it("is a comment, still counted only when it starts the line")
diff --git a/apps/server/src/thing.test.ts b/apps/server/src/thing.test.ts
--- a/apps/server/src/thing.test.ts
+++ b/apps/server/src/thing.test.ts
@@ -3,2 +3,1 @@
-it.effect("old", () => {});
-test("older", () => {});
+  it.effect("new", () => {});
diff --git a/packages/contracts/src/gone.test.ts b/packages/contracts/src/gone.test.ts
deleted file mode 100644
--- a/packages/contracts/src/gone.test.ts
+++ /dev/null
@@ -1,1 +0,0 @@
-it("goes", () => {});
diff --git a/apps/web/src/Menu.test.tsx b/apps/web/src/Menu.browser.test.tsx
similarity index 100%
rename from apps/web/src/Menu.test.tsx
rename to apps/web/src/Menu.browser.test.tsx
diff --git a/apps/web/src/Old.browser.test.tsx b/apps/web/src/New.browser.test.tsx
similarity index 100%
rename from apps/web/src/Old.browser.test.tsx
rename to apps/web/src/New.browser.test.tsx
diff --git a/apps/web/src/Panel.tsx b/apps/web/src/Panel.tsx
--- a/apps/web/src/Panel.tsx
+++ b/apps/web/src/Panel.tsx
@@ -1 +1 @@
+it("is not a test file", () => {});
`;

  it("counts test cases by kind, including deleted files, and finds new or renamed browser files", () => {
    expect(countTestDelta(diff)).toEqual({
      kinds: { browser: 2, server: -1, unit: -1 },
      net: 0,
      newBrowserFiles: [
        "apps/web/src/Panel.browser.test.tsx",
        "apps/web/src/Menu.browser.test.tsx",
      ],
    });
  });

  it("comments only on growth worth a reviewer's attention", () => {
    const quiet = { kinds: { browser: 0, server: 3, unit: 5 }, net: 8, newBrowserFiles: [] };
    expect(render(quiet, "toolspell/toolspell")).toBeNull();
    const growth = { kinds: { browser: 4, server: 10, unit: 12 }, net: 26, newBrowserFiles: [] };
    expect(render(growth, "toolspell/toolspell")).toMatch(
      /\*\*\+26 test cases\*\* \(browser \+4, unit \+12, server \+10\)/,
    );
    expect(render(countTestDelta(diff), "toolspell/toolspell")).toMatch(
      /New browser test files: `apps\/web\/src\/Panel\.browser\.test\.tsx`/,
    );
  });
});

describe("pr-title", () => {
  it.each([
    ["fix: crash on reconnect", true],
    ["feat(web): job list", true],
    ["chore(web,desktop): trim comments", true],
    ["feat(server)!: drop the v1 API", true],
    ["chore(deps): bump vite from 8.0.1 to 8.0.2", true],
    ["Fix: crash on reconnect", false],
    ["fix crash on reconnect", false],
    ["fix:crash on reconnect", false],
    ["fix(): crash on reconnect", false],
    ["fix(web, desktop): crash", false],
    ["wip(web): crash", false],
    ["Bump vite from 8.0.1 to 8.0.2", false],
    ['Revert "fix: crash on reconnect"', false],
  ])("%s passes: %s", (title, passes) => {
    expect(titleProblem(title) === undefined).toBe(passes);
  });
});

describe("pr-body", () => {
  it.each([
    ["## Problem\nx\n\n## Surfaces\nnone needed: docs only\n", true],
    ["## Surfaces\nweb and desktop checked", true],
    ["## Surfaces\r\nnone needed\r\n## Verification\r\nx", true],
    ["## Surfaces\n<!-- placeholder -->\n\n## Verification\nx", false],
    ["## Surfaces\n\n", false],
    ["## Surfaces", false],
    ["## Problem\nSurfaces: none needed", false],
    ["### Surfaces\nnone needed", false],
    ["## Surfaces\n\n## Verification\nx\n\n🤖 Generated with Claude Code", false],
    ["## Surfaces\n<!-- unclosed", false],
    ["## Surfaces\n### Clients\nweb and desktop checked\n## Verification\nx", true],
    ["<!--\n## Surfaces\nnone needed\n-->", false],
    ["```md\n## Surfaces\nnone needed\n```", false],
    ["", false],
  ])("%j passes: %s", (body, passes) => {
    expect(bodyProblem(body) === undefined).toBe(passes);
  });
});

describe("quick-win", () => {
  it.each([
    { open: true, effort: "xs", watchOut: undefined, labels: [], quick: true },
    { open: true, effort: "s", watchOut: "Nothing special", labels: [], quick: true },
    { open: true, effort: "m", watchOut: undefined, labels: [], quick: false },
    { open: true, effort: undefined, watchOut: undefined, labels: [], quick: false },
    { open: true, effort: "xs", watchOut: "Yes", labels: [], quick: false },
    { open: true, effort: "s", watchOut: undefined, labels: [SNOOZED_LABEL], quick: false },
    { open: false, effort: "xs", watchOut: undefined, labels: [], quick: false },
  ])(
    "open $open, Effort $effort, Watch out $watchOut, $labels: $quick",
    ({ open, effort, watchOut, labels, quick }) => {
      const fields = {
        ...(effort && { Effort: effort }),
        ...(watchOut && { "Watch out": watchOut }),
      };
      expect(isQuickWin(open, new Set(labels), fields)).toBe(quick);
    },
  );
});

describe("snooze", () => {
  const now = Date.parse("2026-12-31T12:00:00Z");
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
  const issue = (number: number, snoozes: ReadonlyArray<number>, effort?: string) => ({
    number,
    state: "OPEN",
    labels: { nodes: [{ name: SNOOZED_LABEL }] },
    issueFieldValues: {
      nodes: effort ? [{ name: effort, field: { name: "Effort" } }] : [],
    },
    timelineItems: {
      nodes: [
        { createdAt: daysAgo(40), label: { name: "issue:triage:needed" } },
        ...snoozes.map((days) => ({ createdAt: daysAgo(days), label: { name: SNOOZED_LABEL } })),
      ],
    },
  });

  it("wakes issues snoozed 30 or more days ago, counting from the last snooze", async () => {
    const pages = [
      [issue(1, [30], "xs"), issue(2, [29])],
      [issue(3, [60, 10]), issue(4, []), issue(5, [45])],
    ];
    const calls: Array<string> = [];
    const github = {
      graphql: async (_query: string, { cursor }: { cursor: string | null }) => {
        const index = cursor === null ? 0 : Number(cursor);
        return {
          repository: {
            issues: {
              nodes: pages[index],
              pageInfo: { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) },
            },
          },
        };
      },
      rest: {
        issues: {
          removeLabel: async ({ issue_number, name }: { issue_number: number; name: string }) => {
            calls.push(`#${issue_number} -${name}`);
          },
          addLabels: async ({
            issue_number,
            labels,
          }: {
            issue_number: number;
            labels: string[];
          }) => {
            calls.push(`#${issue_number} +${labels.join(",")}`);
          },
        },
      },
    };
    const core = { info: () => {}, warning: (message: string) => calls.push(message) };
    await wakeSnoozed({ github, context, core, now });
    expect(calls).toEqual([
      `#1 -${SNOOZED_LABEL}`,
      `#1 +${TRIAGE_LABEL}`,
      `#1 +${QUICK_WIN_LABEL}`,
      "#4: no snooze event found, left snoozed",
      `#5 -${SNOOZED_LABEL}`,
      `#5 +${TRIAGE_LABEL}`,
    ]);
  });
});

describe("merge-ready", () => {
  const head = "2564207fd6487a18a11227301a96f963006f733d";
  const ready = {
    labels: [MERGE_READY_LABEL],
    checkRuns: [{ app: { slug: "coderabbitai" }, status: "completed" }],
    reviews: [],
    openThreads: 0,
    lateReviewer: undefined,
  };
  const review = (login: string, state: string) => ({ user: { login }, state });
  const coderabbit = "coderabbitai[bot]";

  it("names its job apart from the status, which a same-named check run would satisfy", () => {
    const workflow = read(".github/workflows/merge-ready.yml");
    expect(workflow).toContain("merge_group:");
    expect(workflow.match(/^ {4}name: (.+)$/m)?.[1]).not.toBe(STATUS_CONTEXT);
    expect(workflow).toContain(`'${MERGE_READY_LABEL}'`);
  });

  it.each([
    ["nothing in the way", {}, undefined],
    ["a triage label", { labels: [MERGE_READY_LABEL, PR_TRIAGE_LABEL] }, /triages/],
    [
      "CodeRabbit still reviewing",
      { checkRuns: [{ app: { slug: "coderabbitai" }, status: "in_progress" }] },
      /still reviewing/,
    ],
    [
      "a rejection a later approval replaced",
      { reviews: [review(coderabbit, "CHANGES_REQUESTED"), review(coderabbit, "APPROVED")] },
      undefined,
    ],
    [
      "a rejection a comment did not replace",
      { reviews: [review(coderabbit, "CHANGES_REQUESTED"), review(coderabbit, "COMMENTED")] },
      /Changes requested by coderabbitai\[bot\]/,
    ],
    [
      "a rejection after an approval",
      { reviews: [review("maintainer", "APPROVED"), review("maintainer", "CHANGES_REQUESTED")] },
      /maintainer/,
    ],
    ["a dismissed rejection", { reviews: [review(coderabbit, "DISMISSED")] }, undefined],
    ["unresolved threads", { openThreads: 2 }, /2 unresolved/],
    ["a bot review after the label", { lateReviewer: coderabbit }, /New review by/],
  ])("%s", (_, change, reason) => {
    const result = refusal({ ...ready, ...change });
    if (reason) expect(result).toMatch(reason);
    else expect(result).toBeUndefined();
  });

  const fakeGitHub = (
    pulls: ReadonlyArray<{ sha: string; labels: ReadonlyArray<string> }>,
    failReviews = false,
  ) => {
    const calls: Array<string> = [];
    let reads = 0;
    let lastRemoval = -1;
    const github = {
      paginate: async (method: () => unknown) => method(),
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      }),
      rest: {
        checks: { listForRef: () => [] },
        pulls: {
          listReviews: () => {
            if (failReviews) throw Object.assign(new Error("Bad Gateway"), { status: 502 });
            return [];
          },
          get: async () => {
            const index = Math.min(reads++, pulls.length - 1);
            const pull = pulls[index]!;
            const names =
              index === lastRemoval
                ? pull.labels.filter((name) => name !== MERGE_READY_LABEL)
                : pull.labels;
            return {
              data: { head: { sha: pull.sha }, labels: names.map((name) => ({ name })) },
            };
          },
        },
        issues: {
          removeLabel: async ({ name }: { name: string }) => {
            calls.push(`-${name}`);
            // The next read of the same snapshot no longer shows the label.
            lastRemoval = Math.min(reads - 1, pulls.length - 1);
          },
        },
        repos: {
          createCommitStatus: async (status: { sha: string; state: string; context: string }) => {
            calls.push(`${status.context}@${status.sha.slice(0, 4)}: ${status.state}`);
          },
        },
      },
    };
    return { github, calls };
  };
  const event = (eventName: string, payload: object) => ({
    ...context,
    serverUrl: "https://github.com",
    runId: 1,
    eventName,
    payload: { pull_request: { number: 7, head: { sha: head } }, ...payload },
  });
  const labelled = { sha: head, labels: [MERGE_READY_LABEL] };
  const unlabelled = { sha: head, labels: [] };
  const botReview = (body: string) => ({
    action: "submitted",
    review: { user: { login: coderabbit, type: "Bot" }, body },
  });
  const removed = `-${MERGE_READY_LABEL}`;

  it.each([
    [
      "a push removes the label",
      "pull_request_target",
      { action: "synchronize" },
      [labelled],
      [removed, "pending"],
    ],
    [
      "a reopen removes the label",
      "pull_request_target",
      { action: "reopened" },
      [labelled],
      [removed, "pending"],
    ],
    [
      "the label sets success",
      "pull_request_target",
      { action: "labeled" },
      [labelled],
      ["success"],
    ],
    [
      "a label removed during the check takes the success back",
      "pull_request_target",
      { action: "labeled" },
      [labelled, unlabelled],
      ["success", "pending"],
    ],
    [
      "a label added while pending is written sets success after it",
      "pull_request_target",
      { action: "unlabeled" },
      [unlabelled, labelled],
      ["pending", "success"],
    ],
    [
      "a label that comes back and goes again leaves pending last",
      "pull_request_target",
      { action: "unlabeled" },
      [unlabelled, labelled, unlabelled],
      ["pending", "success", "pending"],
    ],
    [
      "a label added while pending is written still goes through the refusals",
      "pull_request_target",
      { action: "unlabeled" },
      [unlabelled, { sha: head, labels: [MERGE_READY_LABEL, PR_TRIAGE_LABEL] }],
      ["pending", removed, "failure"],
    ],
    [
      "a label added again while a refusal is written is judged again",
      "pull_request_target",
      { action: "unlabeled" },
      [
        unlabelled,
        { sha: head, labels: [MERGE_READY_LABEL, PR_TRIAGE_LABEL] },
        { sha: head, labels: [MERGE_READY_LABEL] },
      ],
      ["pending", removed, "failure", "success"],
    ],
    [
      "a push while pending is written leaves the new head to the push run",
      "pull_request_target",
      { action: "unlabeled" },
      [unlabelled, { sha: "9".repeat(40), labels: [MERGE_READY_LABEL] }],
      ["pending"],
    ],
    [
      "a label added after a bot review is not refused for that review",
      "pull_request_review",
      botReview("Actionable comments posted: 1"),
      [unlabelled, labelled],
      ["pending", "success"],
    ],
    [
      "a push during the check leaves the new head to the push run",
      "pull_request_target",
      { action: "labeled" },
      [labelled, { sha: "9".repeat(40), labels: [] }],
      ["success"],
    ],
    [
      "a bot review removes the label, then sets failure",
      "pull_request_review",
      botReview("Actionable comments posted: 1"),
      [labelled],
      [removed, "failure"],
    ],
    [
      "a bot reply in a thread changes nothing",
      "pull_request_review",
      botReview(""),
      [labelled],
      ["success"],
    ],
    [
      "a label event for an older head leaves the new head to its push run",
      "pull_request_target",
      { action: "labeled" },
      [{ sha: "9".repeat(40), labels: [MERGE_READY_LABEL] }],
      [],
    ],
    [
      "a push event for an older head keeps a label set for the new head",
      "pull_request_target",
      { action: "synchronize" },
      [{ sha: "9".repeat(40), labels: [MERGE_READY_LABEL] }],
      [],
    ],
    ["no label waits", "pull_request_target", { action: "unlabeled" }, [unlabelled], ["pending"]],
  ])("%s", async (_, eventName, payload, pulls, expected) => {
    const { github, calls } = fakeGitHub(pulls);
    await setMergeReady({ github, context: event(eventName, payload) });
    expect(calls).toEqual(
      expected.map((call) => (call.startsWith("-") ? call : `${STATUS_CONTEXT}@2564: ${call}`)),
    );
  });

  it("sets an error when GitHub fails, so an earlier success does not stay", async () => {
    const { github, calls } = fakeGitHub([labelled], true);
    await expect(
      setMergeReady({ github, context: event("pull_request_target", { action: "labeled" }) }),
    ).rejects.toThrow("Bad Gateway");
    expect(calls).toEqual([`${STATUS_CONTEXT}@2564: error`]);
  });

  it("passes the merge group, whose PRs were ready when they entered the queue", async () => {
    const { github, calls } = fakeGitHub([]);
    await setMergeReady({
      github,
      context: event("merge_group", { merge_group: { head_sha: "abcdef" } }),
    });
    expect(calls).toEqual([`${STATUS_CONTEXT}@abcd: success`]);
  });
});
