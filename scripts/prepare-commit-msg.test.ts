import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

const HOOK = NodePath.resolve(import.meta.dirname, "../.vite-hooks/prepare-commit-msg");
const CODEX = "Co-authored-by: Codex <codex@openai.com>";
const CLAUDE = "Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>";

describe("prepare-commit-msg", () => {
  it.each<[string, { codex: boolean; source?: string; state?: string; message: string }, string]>([
    ["credits a Codex commit", { codex: true, message: "fix: a\n" }, `fix: a\n\n${CODEX}\n`],
    [
      "joins the trailer block another agent started",
      { codex: true, source: "message", message: `fix: a\n\n${CLAUDE}\n` },
      `fix: a\n\n${CLAUDE}\n${CODEX}\n`,
    ],
    [
      "keeps one Codex trailer, whatever its case",
      { codex: true, message: "fix: a\n\nCo-authored-by: Codex <Codex@OpenAI.com>\n" },
      "fix: a\n\nCo-authored-by: Codex <Codex@OpenAI.com>\n",
    ],
    ["leaves commits outside Codex alone", { codex: false, message: "fix: a\n" }, "fix: a\n"],
    ["leaves an amend alone", { codex: true, source: "commit", message: "fix: a\n" }, "fix: a\n"],
    ["leaves a merge alone", { codex: true, source: "merge", message: "Merge\n" }, "Merge\n"],
    [
      "leaves a rebase alone",
      { codex: true, state: "rebase-merge", message: "fix: a\n" },
      "fix: a\n",
    ],
    [
      "leaves a clean revert alone",
      { codex: true, source: "message", state: "MERGE_MSG", message: 'Revert "fix: a"\n' },
      'Revert "fix: a"\n',
    ],
    [
      "keeps an empty message empty, so the commit aborts",
      { codex: true, message: "\n# Please enter the commit message.\n" },
      "\n# Please enter the commit message.\n",
    ],
  ])("%s", (_name, { codex, source, state, message }, expected) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "toolspell-commit-msg-"));
    try {
      NodeChildProcess.execFileSync("git", ["init", "--quiet"], { cwd: dir });
      if (state) NodeFS.mkdirSync(NodePath.join(dir, ".git", state));
      const file = NodePath.join(dir, "COMMIT_EDITMSG");
      NodeFS.writeFileSync(file, message);
      const { CODEX_THREAD_ID: _inherited, ...env } = process.env;
      NodeChildProcess.execFileSync("sh", ["-e", HOOK, file, ...(source ? [source] : [])], {
        cwd: dir,
        env: codex ? { ...env, CODEX_THREAD_ID: "thread" } : env,
      });
      assert.strictEqual(NodeFS.readFileSync(file, "utf8"), expected);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
