// Entry point of the retro-funnel skill: `node scripts/retro/cli.ts <extract|count|usage> [options]`.
// Reads Claude Code transcripts and writes only under the output folder (default `.plans/retro/`,
// gitignored). Maintainer messages are personal: nothing here sends them anywhere.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { countDir, extract } from "./funnel.ts";
import {
  parseRange,
  readLines,
  resolveFolders,
  sessionFiles,
  subagentFiles,
} from "./transcripts.ts";
import { usageReport } from "./usage.ts";

const USAGE = `usage: node scripts/retro/cli.ts <extract|count|usage> [options]
  --dir <path>   checkout whose transcripts to read; a trailing * also takes sibling folders
                 (repeatable; default: the current directory)
  --from <date>  first day, YYYY-MM-DD, local time (default: no limit)
  --to <date>    last day, inclusive (default: no limit)
  --out <path>   output folder (default: .plans/retro/<today>)`;

const { positionals, values } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: "string", multiple: true },
    from: { type: "string" },
    to: { type: "string" },
    out: { type: "string" },
  },
});

const command = positionals[0];
const today = new Date().toLocaleDateString("sv");
const out = NodePath.resolve(values.out ?? NodePath.join(".plans", "retro", today));
const range = parseRange(values.from, values.to);
const folders = resolveFolders(values.dir ?? [process.cwd()]);
const write = (name: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(out, name)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(out, name), text);
};

if (command === "extract") {
  const { rows, sessions, chunks } = extract(sessionFiles(folders), range);
  // Message ids restart at M0001 every run, so tags of an earlier extraction must not survive.
  NodeFS.rmSync(NodePath.join(out, "chunks"), { recursive: true, force: true });
  NodeFS.rmSync(NodePath.join(out, "tags"), { recursive: true, force: true });
  chunks.forEach((chunk, index) =>
    write(`chunks/chunk-${String(index + 1).padStart(2, "0")}.md`, chunk),
  );
  NodeFS.mkdirSync(NodePath.join(out, "tags"), { recursive: true });
  console.log(
    `folders ${folders.length} | sessions with messages ${sessions} | maintainer messages ${rows.length} | chunks ${chunks.length}\nwritten to ${out}/chunks`,
  );
} else if (command === "count") {
  if (!NodeFS.existsSync(NodePath.join(out, "chunks"))) {
    console.error(`No chunks in ${out}. Run extract first, with the same --out.`);
    process.exitCode = 1;
  } else {
    const report = countDir(out);
    write("funnel.md", `${report}\n`);
    console.log(report);
  }
} else if (command === "usage") {
  const report = usageReport(
    sessionFiles(folders).map(readLines),
    subagentFiles(folders).map(readLines),
    range,
  );
  write("usage.md", `${report}\n`);
  console.log(report);
} else {
  console.error(USAGE);
  process.exitCode = 1;
}
