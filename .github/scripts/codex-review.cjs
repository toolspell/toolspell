// Turns the hosted Codex review into a commit status a ruleset can require; Codex never approves.
// Whether Codex reviewed the head comes from undocumented metadata in its summary comment, so
// anything unreadable fails. Findings count until their thread is resolved, because the metadata
// only reflects Codex's latest review.
const CODEX_BOT = "chatgpt-codex-connector[bot]";
const STATUS_CONTEXT = "Codex review";
const SUMMARY_MARKER = "<!-- codex-pull-request-review-summary -->";
const STATE = /<!-- codex-review-state:v1 (\{.*?\}) -->/;
const THREADS = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        nodes { isResolved comments(first: 1) { nodes { author { login } } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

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
function verdict(review, headSha, openThreads) {
  if (!review) return { state: "failure", description: "Codex review summary is unreadable" };
  if (review.commit_sha !== headSha) {
    return { state: "pending", description: "Waiting for Codex to review the latest commit" };
  }
  if (review.status !== "completed") return { state: "pending", description: "Codex is reviewing" };
  if (openThreads > 0) {
    return { state: "failure", description: `Resolve ${openThreads} open Codex thread(s)` };
  }
  return { state: "success", description: "Codex reviewed, no open threads" };
}

/** Unresolved review threads that Codex started. GraphQL logins drop the `[bot]` suffix. */
async function countOpenThreads(github, variables) {
  const login = CODEX_BOT.replace(/\[bot\]$/, "");
  let open = 0;
  let cursor = null;
  do {
    const { repository } = await github.graphql(THREADS, { ...variables, cursor });
    const { nodes, pageInfo } = repository.pullRequest.reviewThreads;
    open += nodes.filter(
      (thread) => !thread.isResolved && thread.comments.nodes[0]?.author?.login === login,
    ).length;
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
  return open;
}

// Reads the current PR state instead of the event payload, so rerunning the job re-evaluates
// after threads are resolved: resolving one triggers no workflow.
async function run({ github, context }) {
  const { owner, repo } = context.repo;
  const pull_number = (context.payload.issue ?? context.payload.pull_request).number;
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number });
  const setStatus = (status, target_url) =>
    github.rest.repos.createCommitStatus({
      owner,
      repo,
      sha: pull.head.sha,
      context: STATUS_CONTEXT,
      target_url,
      ...status,
    });
  try {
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
    const openThreads = await countOpenThreads(github, { owner, repo, number: pull_number });
    await setStatus(
      verdict(readReviewState(summary.body), pull.head.sha, openThreads),
      summary.html_url,
    );
  } catch (error) {
    // Otherwise an earlier success on this commit would stay in effect.
    await setStatus({ state: "error", description: "Could not read the Codex review" });
    throw error;
  }
}

module.exports = { CODEX_BOT, readReviewState, run, verdict };
