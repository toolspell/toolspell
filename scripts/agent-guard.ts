// PreToolUse hook for Claude Code and Codex (.claude/settings.json, .codex/config.toml). Blocks
// reading env files other than .env.example, and git commits or pushes that skip hooks. Exit 2
// with a reason blocks the call. Permission globs cannot say "except" or parse options.
import * as NodePath from "node:path";

export const isEnvFile = (path: string) => {
  const name = NodePath.basename(path);
  return name === ".env" || (name.startsWith(".env.") && name !== ".env.example");
};

const SEPARATORS = new Set([";", "&", "|", "(", ")", "`", "<", ">", "\n"]);

/** Splits a shell command into simple commands of unquoted words. Good enough for a guard. */
export const parseShell = (command: string): ReadonlyArray<ReadonlyArray<string>> => {
  const commands: Array<Array<string>> = [];
  let words: Array<string> = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end;
      word = (word ?? "") + command.slice(i + 1, stop);
      i = stop;
    } else if (char === '"') {
      let value = "";
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\" && i + 1 < command.length) i++;
        value += command[i];
      }
      word = (word ?? "") + value;
    } else if (char === "\\" && i + 1 < command.length) {
      word = (word ?? "") + command[++i];
    } else if (char === "$" && command[i + 1] === "(") {
      endCommand();
      i++;
    } else if (SEPARATORS.has(char)) {
      endCommand();
    } else if (char === " " || char === "\t") {
      endWord();
    } else {
      word = (word ?? "") + char;
    }
  }
  endCommand();
  return commands;
};

const WRAPPERS = new Set(["env", "command", "exec", "nohup", "sudo", "time", "xargs"]);
const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

const LONG_WITH_VALUE: Record<string, ReadonlyArray<string>> = {
  commit: [
    "--message",
    "--file",
    "--reuse-message",
    "--reedit-message",
    "--fixup",
    "--squash",
    "--author",
    "--date",
    "--template",
    "--cleanup",
    "--trailer",
    "--pathspec-from-file",
  ],
  push: ["--push-option", "--repo", "--receive-pack", "--exec"],
};
// Short options whose value is the rest of the cluster or, if empty, the next word.
const SHORT_WITH_VALUE: Record<string, string> = { commit: "mFCct", push: "o" };
// Short options whose value can only be attached (`-Skey`), so they end the cluster.
const SHORT_ATTACHED: Record<string, string> = { commit: "Su", push: "" };

// git accepts any unambiguous prefix of a long option; `--no-ver` is ambiguous with --no-verbose.
const isNoVerify = (name: string) => name.length >= 9 && "--no-verify".startsWith(name);

const gitBypass = (args: ReadonlyArray<string>): string | undefined => {
  let i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const arg = args[i]!;
    if (/core\.hookspath/i.test(arg === "-c" ? (args[i + 1] ?? "") : arg)) {
      return "overriding core.hooksPath skips the repository's git hooks";
    }
    if (GIT_GLOBAL_WITH_VALUE.has(arg)) i++;
  }
  const subcommand = args[i];
  if (subcommand !== "commit" && subcommand !== "push") return undefined;
  const longWithValue = LONG_WITH_VALUE[subcommand]!;
  for (i++; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const name = arg.split("=")[0]!;
      if (isNoVerify(name)) return `git ${subcommand} --no-verify skips the repository's git hooks`;
      if (!arg.includes("=") && name.length > 3 && longWithValue.some((o) => o.startsWith(name))) {
        i++;
      }
    } else if (arg.startsWith("-")) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!;
        if (subcommand === "commit" && flag === "n") {
          return "git commit -n skips the repository's git hooks";
        }
        if (SHORT_ATTACHED[subcommand]!.includes(flag)) break;
        if (SHORT_WITH_VALUE[subcommand]!.includes(flag)) {
          if (j === arg.length - 1) i++;
          break;
        }
      }
    }
  }
  return undefined;
};

/** Returns why a shell command must not run, or undefined if it may. */
export const checkCommand = (command: string): string | undefined => {
  for (const words of parseShell(command)) {
    for (const word of words) {
      if (word.split("=").some(isEnvFile)) {
        return `${word} may hold secrets; only .env.example is readable`;
      }
    }
    let start = 0;
    while (
      start < words.length &&
      (WRAPPERS.has(words[start]!) || /^[A-Za-z_]\w*=/.test(words[start]!))
    ) {
      start++;
    }
    if (NodePath.basename(words[start] ?? "") === "git") {
      const reason = gitBypass(words.slice(start + 1));
      if (reason !== undefined) return reason;
    }
  }
  return undefined;
};

interface ToolCall {
  readonly tool_name?: string;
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
