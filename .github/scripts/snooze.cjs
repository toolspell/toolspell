// Sends issues snoozed 30 or more days ago back to triage. The time a label was added is only in
// the issue's timeline, so one paginated query reads it for every snoozed issue.
const { ISSUE_FIELDS, SNOOZED_LABEL, syncQuickWin } = require("./quick-win.cjs");

const SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;
const TRIAGE_LABEL = "issue:triage:needed";

const SNOOZED_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      issues(states: OPEN, labels: ["${SNOOZED_LABEL}"], first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ${ISSUE_FIELDS}
          timelineItems(itemTypes: [LABELED_EVENT], last: 50) {
            nodes { ... on LabeledEvent { createdAt label { name } } }
          }
        }
      }
    }
  }`;

// The latest snooze counts, so a re-snoozed issue starts over. Undefined when the snooze is older
// than the 50 label events the query reads.
function snoozedAt(issue) {
  const events = issue.timelineItems.nodes.filter((event) => event.label?.name === SNOOZED_LABEL);
  const last = events.at(-1);
  return last && Date.parse(last.createdAt);
}

function isDue(issue, now) {
  const since = snoozedAt(issue);
  return since !== undefined && now - since >= SNOOZE_MS;
}

async function run({ github, context, core, now = Date.now() }) {
  // Read every page before changing labels, so unlabeling cannot shift a page under the cursor.
  const issues = [];
  let cursor = null;
  do {
    const { repository } = await github.graphql(SNOOZED_QUERY, { ...context.repo, cursor });
    issues.push(...repository.issues.nodes);
    const { hasNextPage, endCursor } = repository.issues.pageInfo;
    cursor = hasNextPage ? endCursor : null;
  } while (cursor);

  for (const issue of issues) {
    if (snoozedAt(issue) === undefined) {
      core.warning(`#${issue.number}: no snooze event found, left snoozed`);
      continue;
    }
    if (!isDue(issue, now)) continue;
    const target = { ...context.repo, issue_number: issue.number };
    await github.rest.issues.removeLabel({ ...target, name: SNOOZED_LABEL });
    await github.rest.issues.addLabels({ ...target, labels: [TRIAGE_LABEL] });
    core.info(`#${issue.number}: woke up, back to triage`);
    const labels = new Set(issue.labels.nodes.map((label) => label.name));
    labels.delete(SNOOZED_LABEL);
    labels.add(TRIAGE_LABEL);
    await syncQuickWin({ github, context, core, issue, labels });
  }
}

module.exports = { TRIAGE_LABEL, run };
