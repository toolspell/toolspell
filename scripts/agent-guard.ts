// PreToolUse hook for Claude Code and Codex (.claude/settings.json, .codex/config.toml). Blocks
// reading env files other than .env.example, and git commits or pushes that skip hooks. Exit 2
// with a reason blocks the call. Permission globs cannot say "except" or parse options.
import * as NodePath from "node:path";

export const isEnvFile = (path: string) => {
  const name = NodePath.basename(path);
  return name === ".env" || (name.startsWith(".env.") && name !== ".env.example");
};

// A filter such as `.env*`, `*.{env,local}` or `*env` might select an env file.
const mayMatchEnvFile = (glob: string) => {
  const name = glob.split("/").at(-1) ?? "";
  return name !== ".env.example" && (name.includes(".env") || /[*?\]{},]env/.test(name));
};

const SEPARATORS = new Set([";", "&", "|", "(", ")", "`", "<", ">", "\n"]);

/** Index of the `)` or backtick that closes the substitution starting at `start`. */
const substitutionEnd = (command: string, start: number) => {
  if (command[start] === "`") {
    const end = command.indexOf("`", start + 1);
    return end < 0 ? command.length : end;
  }
  let depth = 0;
  for (let i = start + 1; i < command.length; i++) {
    if (command[i] === "\\") i++;
    else if (command[i] === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return command.length;
      i = end;
    } else if (command[i] === '"') {
      for (i++; i < command.length && command[i] !== '"'; i++) if (command[i] === "\\") i++;
    } else if (command[i] === "(") depth++;
    else if (command[i] === ")" && --depth === 0) return i;
  }
  return command.length;
};

/** Splits a shell command into simple commands of unquoted words. Good enough for a guard. */
export const parseShell = (command: string): ReadonlyArray<ReadonlyArray<string>> => {
  const commands: Array<ReadonlyArray<string>> = [];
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
        if (command[i] === "\\" && command[i + 1] === "\n") {
          i++;
          continue;
        }
        if (command[i] === "\\" && i + 1 < command.length) i++;
        else if (command[i] === "`" || (command[i] === "$" && command[i + 1] === "(")) {
          const end = substitutionEnd(command, i);
          commands.push(...parseShell(command.slice(i + (command[i] === "`" ? 1 : 2), end)));
          i = end;
          continue;
        }
        value += command[i];
      }
      word = (word ?? "") + value;
    } else if (char === "\\" && command[i + 1] === "\n") {
      i++;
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
const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{"]);
const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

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

// These change the index or working tree without printing contents, so they may name env files.
// Patch mode prints diffs and --pathspec-from-file echoes lines it reads, so both lose the exemption.
const GIT_INDEX_ONLY = new Set(["rm", "reset", "restore"]);
const readsContent = (arg: string) => {
  const name = arg.split("=")[0]!;
  return (
    (name.length >= 4 && "--patch".startsWith(name)) ||
    (name.length >= 4 && "--pathspec-from-file".startsWith(name)) ||
    /^-[^-]*p/.test(arg)
  );
};

/** Skips git's global options; returns the subcommand index, or why the options are refused. */
const gitSubcommand = (args: ReadonlyArray<string>): number | string => {
  let i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const arg = args[i]!;
    if (
      /core\.hookspath/i.test(arg === "-c" || arg === "--config-env" ? (args[i + 1] ?? "") : arg)
    ) {
      return "overriding core.hooksPath skips the repository's git hooks";
    }
    if (GIT_GLOBAL_WITH_VALUE.has(arg)) i++;
  }
  return i;
};

const gitBypass = (args: ReadonlyArray<string>, at: number): string | undefined => {
  let i = at;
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
    let start = 0;
    while (
      start < words.length &&
      (WRAPPERS.has(words[start]!) ||
        KEYWORDS.has(words[start]!) ||
        /^[A-Za-z_]\w*=/.test(words[start]!))
    ) {
      start++;
    }
    // Wrapper options (`env -u NAME`, `sudo -u user`) hide where the command starts: check every git.
    const wrapped = words.slice(0, start).some((w) => WRAPPERS.has(w));
    const gits = words.flatMap((w, k) =>
      (k === start || (wrapped && k > start)) && NodePath.basename(w) === "git"
        ? [words.slice(k + 1)]
        : [],
    );
    let indexOnly = false;
    for (const [n, git] of gits.entries()) {
      const at = gitSubcommand(git);
      if (typeof at === "string") return at;
      const reason = gitBypass(git, at);
      if (reason !== undefined) return reason;
      if (n === 0 && NodePath.basename(words[start] ?? "") === "git") {
        indexOnly = GIT_INDEX_ONLY.has(git[at] ?? "") && !git.slice(at + 1).some(readsContent);
      }
    }
    const word = indexOnly ? undefined : words.find((w) => w.split(/[=:]/).some(isEnvFile));
    if (word !== undefined) return `${word} may hold secrets; only .env.example is readable`;
  }
  return undefined;
};

interface ToolCall {
  readonly tool_name?: string;
  readonly tool_input?: {
    readonly command?: string;
    readonly file_path?: string;
    readonly path?: string;
    readonly glob?: string;
  };
}

export const checkToolCall = (call: ToolCall): string | undefined => {
  const input = call.tool_input ?? {};
  if (typeof input.command === "string") return checkCommand(input.command);
  const path = input.file_path ?? input.path;
  if (typeof path === "string" && isEnvFile(path)) {
    return `${path} may hold secrets; only .env.example is readable`;
  }
  if (typeof input.glob === "string" && mayMatchEnvFile(input.glob)) {
    return `the file filter ${input.glob} may match env files; only .env.example is readable`;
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
