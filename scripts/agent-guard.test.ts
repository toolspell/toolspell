import { describe, expect, it } from "vite-plus/test";

import { checkCommand, checkToolCall } from "./agent-guard.ts";

describe("checkCommand", () => {
  it.each([
    "git commit --no-verify -m x",
    "git commit -m x --no-verify",
    "git commit --no-veri -m x",
    "git commit -n -m x",
    "git commit -m x -n",
    "git commit -an -m x",
    "git commit -anm x",
    "git -C /repo commit -n",
    "git -c core.hooksPath=/dev/null commit -m x",
    "FOO=1 git commit -n",
    "vp i && git commit -qn -m x",
    "echo $(git commit -n)",
    "git push --no-verify origin HEAD",
    "git push origin HEAD --no-verify",
    "cat .env",
    "cat apps/server/.env.local",
    "source ./.env",
    "node --env-file=.env.production app.js",
    "grep KEY < .env",
    "cat '.env'",
    `printf '%s' "$(cat .env)"`,
    'echo "`cat .env.local`"',
    'echo "ok $(git commit -n -m x)"',
    "git show HEAD:.env",
    "git diff -- .env",
    "git reset --patch -- .env",
    "git restore -p .env.local",
    "git reset -qp .env",
    "git \\\n  commit -n -m x",
    "HOOKS=/dev/null git --config-env core.hooksPath=HOOKS commit -m x",
    "env -u GUARD_UNUSED git commit -n -m x",
    "sudo -u me git push --no-verify",
    "if git commit -n -m x; then echo ok; fi",
    "while git push --no-verify; do sleep 1; done",
    "! git commit -n -m x",
    "env cat git rm .env",
    `echo "$(printf ')'; cat .env.local)"`,
    "git restore --pathspec-from-file=.env.local",
    "git rm --pathspec-from-file .env",
    'git "\\\n"commit -n -m x',
    `echo "$(echo ")"; cat .env.local)"`,
  ])("blocks %s", (command) => {
    expect(checkCommand(command)).toBeDefined();
  });

  it.each([
    "git commit -m x",
    "git commit -am 'skip -n and --no-verify in a message'",
    'git commit -m "a" -m "use -n to dry-run"',
    "git commit -F msg.txt",
    "git commit --message -n",
    "git commit -- -n",
    "git push -n origin HEAD",
    "git push -o --no-verify origin HEAD",
    "git log -n 3",
    "cat .env.example",
    "git add .env.example",
    "git rm --cached -- .env",
    "git reset HEAD .env.local",
    "git restore --staged .env",
    "git \\\n  commit -m x",
    "git --config-env user.name=NAME commit -m x",
    "env -u FOO git commit -m x",
    `git commit -m "keep $HOME and (parens) literal"`,
    "echo .environment",
    "vp run check:changed",
    `echo "$(echo 'unclosed)"`,
  ])("allows %s", (command) => {
    expect(checkCommand(command)).toBeUndefined();
  });
});

describe("checkToolCall", () => {
  it.each([
    [{ tool_name: "Read", tool_input: { file_path: "/repo/.env" } }, true],
    [{ tool_name: "Read", tool_input: { file_path: "/repo/sub/.env.local" } }, true],
    [{ tool_name: "Grep", tool_input: { path: ".env.test" } }, true],
    [{ tool_name: "Grep", tool_input: { path: ".", glob: ".env" } }, true],
    [{ tool_name: "Grep", tool_input: { path: ".", glob: "**/.env*" } }, true],
    [{ tool_name: "Grep", tool_input: { path: ".", glob: "*env" } }, true],
    [{ tool_name: "Grep", tool_input: { path: ".", glob: "*.{env,local}" } }, true],
    [{ tool_name: "Grep", tool_input: { path: ".", glob: "*.{ts,env}" } }, true],
    [{ tool_name: "Grep", tool_input: { path: ".", glob: "**/.env.example" } }, false],
    [{ tool_name: "Grep", tool_input: { path: ".", glob: "*.ts" } }, false],
    [{ tool_name: "Bash", tool_input: { command: "git commit -n" } }, true],
    [{ tool_name: "Read", tool_input: { file_path: "/repo/.env.example" } }, false],
    [{ tool_name: "Read", tool_input: { file_path: "/repo/README.md" } }, false],
    [{ tool_name: "WebSearch", tool_input: {} }, false],
  ] as const)("checks %j", (call, blocked) => {
    expect(checkToolCall(call) !== undefined).toBe(blocked);
  });
});
