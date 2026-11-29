// Turns the hosted Codex review into a commit status a ruleset can require: Codex itself only
// comments and never approves. Run by codex-review.yml when the Codex bot writes a PR comment.
// The state comes from metadata in Codex's summary comment, which OpenAI does not document;
// anything unreadable fails the status instead of passing it.
const CODEX_BOT = "chatgpt-codex-connector[bot]";
const STATUS_CONTEXT = "Codex review";
const SUMMARY_MARKER = "<!-- codex-pull-request-review-summary -->";
const STATE = /<!-- codex-review-state:v1 (\{.*?\}) -->/;

/** The code review part of a summary comment's metadata, or undefined when unreadable. */
function readReviewState(body) {
  const match = STATE.exec(body ?? "");
  if (!match) return undefined;
  try {
    const review = JSON.parse(match[1]).code_review;
    return review && typeof review === "object" ? review : undefined;
  } catch {
    return undefined;
  }
}

/** The commit status for the PR head, given the latest review state. */
function verdict(review, headSha) {
  if (!review) return { state: "failure", description: "Codex review summary is unreadable" };
  if (review.commit_sha !== headSha) {
    return { state: "pending", description: "Waiting for Codex to review the latest commit" };
  }
  if (review.status !== "completed") return { state: "pending", description: "Codex is reviewing" };
  if (review.has_unresolved_findings !== false) {
    return { state: "failure", description: "Codex has unresolved findings" };
  }
  return { state: "success", description: "Codex has no unresolved findings" };
}

// Reads the current PR and comments instead of the event payload, so rerunning the job
// re-evaluates after findings are resolved without a new comment.
async function run({ github, context }) {
  const { owner, repo } = context.repo;
  const pull_number = context.payload.issue.number;
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number });
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: pull_number,
    per_page: 100,
  });
  const summary = comments
    .filter(
      (comment) => comment.user?.login === CODEX_BOT && comment.body?.includes(SUMMARY_MARKER),
    )
    .at(-1);
  if (!summary) return;
  const { state, description } = verdict(readReviewState(summary.body), pull.head.sha);
  await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: pull.head.sha,
    state,
    context: STATUS_CONTEXT,
    description,
    target_url: summary.html_url,
  });
}

module.exports = { CODEX_BOT, readReviewState, run, verdict };
