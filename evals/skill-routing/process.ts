import * as NodeChildProcess from "node:child_process";

export interface Finished {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  /** Called per stdout line; returning true ends the process early. */
  readonly onLine?: (line: string) => boolean;
}

export const run = (command: string, args: ReadonlyArray<string>, options: RunOptions) =>
  new Promise<Finished>((resolve) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let pending = "";
    let stopped = false;
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk;
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      // Lines that arrive after the decision belong to a process that is already ending.
      if (!stopped && lines.some((line) => options.onLine?.(line) === true)) {
        stopped = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

/** The tool's version line, or undefined when it is not installed. */
export const version = async (command: string) => {
  const result = await run(command, ["--version"], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 15_000,
  });
  return result.code === 0 ? result.stdout.trim().split("\n")[0] : undefined;
};

/** Runs `tasks` with at most `limit` in flight, keeping their order in the result. */
export const pool = async <A>(limit: number, tasks: ReadonlyArray<() => Promise<A>>) => {
  const results: Array<A> = [];
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await tasks[index]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
};

export const tail = (text: string, lines = 5) => text.trim().split("\n").slice(-lines).join("\n");
