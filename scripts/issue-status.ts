// Sets the status of a GitHub issue by name: `vp run issue:status <number> <status name>`.
// `gh issue edit` has no flag for the status, so this uses the GraphQL `setIssueStatus` mutation.
import * as NodeChildProcess from "node:child_process";

interface Status {
  readonly id: string;
  readonly name: string;
}

export const parseArgs = (args: ReadonlyArray<string>) => {
  const number = /^#?(\d+)$/.exec(args[0] ?? "")?.[1];
  const name = args.slice(1).join(" ").trim();
  if (number === undefined || name === "") {
    throw new Error('Usage: vp run issue:status <number> <status name>, e.g. 148 "In progress"');
  }
  return { number: Number(number), name };
};

export const findStatus = (statuses: ReadonlyArray<Status>, name: string) => {
  const wanted = name.trim().toLowerCase();
  const status = statuses.find((candidate) => candidate.name.toLowerCase() === wanted);
  if (status === undefined) {
    throw new Error(
      `No status "${name}". Choose one of: ${statuses.map((s) => s.name).join(", ")}`,
    );
  }
  return status;
};

const graphql = (query: string, fields: Readonly<Record<string, string | number>>) => {
  const flags = Object.entries(fields).flatMap(([key, value]) => [
    typeof value === "number" ? "-F" : "-f",
    `${key}=${value}`,
  ]);
  const out = NodeChildProcess.execFileSync(
    "gh",
    ["api", "graphql", "-f", `query=${query}`, ...flags],
    { encoding: "utf8" },
  );
  return JSON.parse(out).data;
};

const run = (args: ReadonlyArray<string>) => {
  const { number, name } = parseArgs(args);
  const repo = JSON.parse(
    NodeChildProcess.execFileSync("gh", ["repo", "view", "--json", "owner,name"], {
      encoding: "utf8",
    }),
  ) as { owner: { login: string }; name: string };
  const found = graphql(
    `
      query ($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          issue(number: $number) {
            id
            status {
              name
            }
          }
        }
        organization(login: $owner) {
          planningStatuses(first: 20) {
            nodes {
              id
              name
            }
          }
        }
      }
    `,
    { owner: repo.owner.login, repo: repo.name, number },
  );
  const issue = found.repository.issue;
  const status = findStatus(found.organization.planningStatuses.nodes, name);
  const done = graphql(
    `
      mutation ($issueId: ID!, $statusId: ID!) {
        setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) {
          issue {
            status {
              name
            }
          }
        }
      }
    `,
    { issueId: issue.id, statusId: status.id },
  );
  console.log(
    `#${number}: ${issue.status?.name ?? "no status"} -> ${done.setIssueStatus.issue.status.name}`,
  );
};

if (import.meta.main) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
