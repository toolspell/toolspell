// Preloaded with `node --import` by `vp run dev --audit-env`. Logs each env var name once per
// reading file, never values. Visibility for dev only, not a security boundary: code can still
// read the environment another way.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const FRAME = /(?:\(|at )((?:file:\/\/\/?)?(?:[A-Za-z]:[\\/]|\/).+?):(\d+:\d+)\)?$/u;
// Dot folders such as Vite's .vite-temp hold the project's own bundled files.
const DEPENDENCY =
  /node_modules[/\\](?:\.pnpm[/\\][^/\\]+[/\\]node_modules[/\\])?(?!\.)((?:@[^/\\]+[/\\])?[^/\\]+)/u;

const checkout = NodePath.dirname(import.meta.dirname);
const self = NodeURL.fileURLToPath(import.meta.url);
const seen = new Set<string>();
// A copy such as `{ ...process.env }` lists the keys, then reads each one from the same call site.
const copies = new Set<string>();
let reporting = false;

/** The first frame outside this file and Node's internals: a dependency's name, or a path. */
const reader = () => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 20;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  for (const line of stack.split("\n").slice(1)) {
    const frame = FRAME.exec(line);
    if (frame === null) continue;
    const path = frame[1]!.startsWith("file:") ? NodeURL.fileURLToPath(frame[1]!) : frame[1]!;
    if (path === self) continue;
    const relative = NodePath.relative(checkout, path);
    const file = DEPENDENCY.exec(path)?.[1] ?? (relative.startsWith("..") ? path : relative);
    return { file, site: `${path}:${frame[2]}` };
  }
  return { file: "node", site: "node" };
};

const report = (name: string | undefined) => {
  // JSON.stringify and inherited methods probe these names; they are not env reads.
  if (reporting || (name !== undefined && (name === "toJSON" || name in Object.prototype))) return;
  reporting = true;
  try {
    const { file, site } = reader();
    if (name === undefined) copies.add(site);
    else if (copies.has(site)) return;
    const key = `${name ?? "*"}\0${file}`;
    if (seen.has(key)) return;
    seen.add(key);
    const what = name === undefined ? "copied the environment" : `read ${name}`;
    process.stderr.write(`[env-audit] pid ${process.pid} ${file} ${what}\n`);
  } finally {
    reporting = false;
  }
};

process.env = new Proxy(process.env, {
  get(target, name, receiver) {
    if (typeof name === "string") report(name);
    return Reflect.get(target, name, receiver);
  },
  // Without the target as receiver, a write defines a partial descriptor, which process.env rejects.
  set: (target, name, value) => Reflect.set(target, name, value),
  has(target, name) {
    if (typeof name === "string") report(name);
    return Reflect.has(target, name);
  },
  ownKeys(target) {
    report(undefined);
    return Reflect.ownKeys(target);
  },
});
