// PreToolUse hook for Claude Code and Codex (.claude/settings.json, .codex/config.toml). Catches
// the common slips: reading env files other than .env.example, and git commits or pushes that skip
// hooks. Exit 2 with a reason blocks the call. Not a shell parser; gitleaks in CI is the backstop.
import * as NodePath from "node:path";

export const isEnvFile = (path: string) => {
  const name = NodePath.basename(path);
  return name === ".env" || (name.startsWith(".env.") && name !== ".env.example");
};

/** Splits a command at `;`, `&` and `|` into lists of words, keeping quoted text as one word. */
const parseCommands = (command: string) => {
  const commands: Array<Array<string>> = [[]];
  for (const [token] of command.matchAll(/"[^"]*"|'[^']*'|[;&|]+|[^\s;&|]+/g)) {
    if (/^[;&|]+$/.test(token)) commands.push([]);
    else commands.at(-1)!.push(token.replace(/^(["'])(.*)\1$/, "$2"));
  }
  return commands;
};

const skipsHooks = (subcommand: string, args: ReadonlyArray<string>) => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return false;
    if (arg.startsWith("--no-verify")) return true;
    if (subcommand !== "commit" || !/^-[^-]/.test(arg)) continue;
    // In a short cluster such as `-anm msg`, `-m` or `-F` takes the rest or the next word.
    for (const flag of arg.slice(1)) {
      if (flag === "n") return true;
      if (flag === "m" || flag === "F") {
        if (arg.endsWith(flag)) i++;
        break;
      }
    }
  }
  return false;
};

/** Returns why a shell command must not run, or undefined if it may. */
export const checkCommand = (command: string): string | undefined => {
  for (const words of parseCommands(command)) {
    const envWord = words.find((word) => word.split(/[=:]/).some(isEnvFile));
    if (envWord !== undefined) return `${envWord} may hold secrets; only .env.example is readable`;
    const git = words.findIndex((word) => NodePath.basename(word) === "git");
    const subcommand = words[git + 1];
    if (git >= 0 && (subcommand === "commit" || subcommand === "push")) {
      if (skipsHooks(subcommand, words.slice(git + 2))) {
        return `this git ${subcommand} skips the repository's git hooks`;
      }
    }
  }
  return undefined;
};

interface ToolCall {
  readonly tool_input?: {
    readonly command?: string;
    readonly file_path?: string;
    readonly path?: string;
  };
}

export const checkToolCall = (call: ToolCall): string | undefined => {
  const input = call.tool_input ?? {};
  if (typeof input.command === "string") return checkCommand(input.command);
  const path = input.file_path ?? input.path;
  if (typeof path === "string" && isEnvFile(path)) {
    return `${path} may hold secrets; only .env.example is readable`;
  }
  return undefined;
};

if (import.meta.main) {
  const chunks: Array<Buffer> = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const reason = checkToolCall(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ToolCall);
  if (reason !== undefined) {
    process.stderr.write(`Blocked by scripts/agent-guard.ts: ${reason}.\n`);
    process.exitCode = 2;
  }
}
