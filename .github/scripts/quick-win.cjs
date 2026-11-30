// Keeps `issue:quick-win` equal to the rule in .github/labels.json. Issue fields live in the org
// settings, not in this repository. quick-win.yml runs this on issue changes, and snooze.cjs runs
// it after waking an issue, since label changes made with the Actions token start no workflow.
const QUICK_WIN_LABEL = "issue:quick-win";
const SNOOZED_LABEL = "issue:triage:snoozed";
const QUICK_EFFORTS = new Set(["xs", "s"]);

// Spread into an issue query, as in ISSUE_QUERY.
const ISSUE_FIELDS = `
  number
  state
  labels(first: 100) { nodes { name } }
  issueFieldValues(first: 20) {
    nodes {
      ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } }
    }
  }`;

const ISSUE_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) { ${ISSUE_FIELDS} }
    }
  }`;

function fieldsOf(issue) {
  const fields = {};
  for (const value of issue.issueFieldValues.nodes) {
    if (value.field?.name) fields[value.field.name] = value.name;
  }
  return fields;
}

// Watch out blocks only on "Yes": empty and "Nothing special" both qualify.
function isQuickWin(open, labels, fields) {
  return (
    open &&
    QUICK_EFFORTS.has(fields.Effort) &&
    fields["Watch out"] !== "Yes" &&
    !labels.has(SNOOZED_LABEL)
  );
}

async function syncQuickWin({ github, context, core, issue, labels }) {
  const want = isQuickWin(issue.state === "OPEN", labels, fieldsOf(issue));
  if (want === labels.has(QUICK_WIN_LABEL)) return;
  const target = { ...context.repo, issue_number: issue.number };
  if (want) {
    await github.rest.issues.addLabels({ ...target, labels: [QUICK_WIN_LABEL] });
    core.info(`#${issue.number}: added ${QUICK_WIN_LABEL}`);
  } else {
    try {
      await github.rest.issues.removeLabel({ ...target, name: QUICK_WIN_LABEL });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    core.info(`#${issue.number}: removed ${QUICK_WIN_LABEL}`);
  }
}

async function run({ github, context, core }) {
  const { repository } = await github.graphql(ISSUE_QUERY, {
    ...context.repo,
    number: context.payload.issue.number,
  });
  const issue = repository.issue;
  const labels = new Set(issue.labels.nodes.map((label) => label.name));
  await syncQuickWin({ github, context, core, issue, labels });
}

module.exports = {
  ISSUE_FIELDS,
  QUICK_WIN_LABEL,
  SNOOZED_LABEL,
  isQuickWin,
  run,
  syncQuickWin,
};
