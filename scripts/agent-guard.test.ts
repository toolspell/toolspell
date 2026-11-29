import { describe, expect, it } from "vite-plus/test";

import { checkCommand, checkToolCall } from "./agent-guard.ts";

describe("checkCommand", () => {
  it.each([
    "git commit --no-verify -m x",
    "git commit -m x --no-verify",
    "git commit -n -m x",
    "git commit -an -m x",
    "vp i && git commit -m x -n",
    "git push origin HEAD --no-verify",
    "cat .env",
    "cat apps/server/.env.local",
    "node --env-file=.env.production app.js",
  ])("blocks %s", (command) => {
    expect(checkCommand(command)).toBeDefined();
  });

  it.each([
    "git commit -m x",
    "git commit -am 'mention -n and --no-verify'",
    "git push -n origin HEAD",
    "cat .env.example",
    "cp .env.example docs/sample.txt",
    "git log -n 3",
  ])("allows %s", (command) => {
    expect(checkCommand(command)).toBeUndefined();
  });
});

describe("checkToolCall", () => {
  it.each([
    [{ tool_input: { file_path: "/repo/sub/.env.local" } }, true],
    [{ tool_input: { path: ".env" } }, true],
    [{ tool_input: { file_path: "/repo/.env.example" } }, false],
    [{ tool_input: { command: "git commit -n" } }, true],
  ] as const)("checks %j", (call, blocked) => {
    expect(checkToolCall(call) !== undefined).toBe(blocked);
  });
});
