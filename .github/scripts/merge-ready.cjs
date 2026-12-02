// Turns the pr:merge-ready label into a "Merge ready" commit status a ruleset can require. The label
// is a claim that someone read every review, bodies included; this only refuses claims the API can
// disprove. A refusal removes the label, so the label and a successful status always go together.
const STATUS_CONTEXT = "Merge ready";
const MERGE_READY_LABEL = "pr:merge-ready";
const PR_TRIAGE_LABEL = "pr:triage:needed";
const CODERABBIT_APP = "coderabbitai";
const THREADS = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        nodes { isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

/** Logins whose latest approving or rejecting review rejects; GitHub drops dismissed reviews too. */
function rejectingReviewers(reviews) {
  const decisions = new Map();
  for (const review of reviews) {
    if (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED") {
      decisions.set(review.user?.login, review.state);
    } else if (review.state === "DISMISSED") {
      decisions.delete(review.user?.login);
    }
  }
  return [...decisions]
    .filter(([, state]) => state === "CHANGES_REQUESTED")
    .map(([login]) => login);
}

/** Why the PR is not ready yet, or undefined. `lateReviewer` sent a review after the label. */
function refusal({ labels, checkRuns, reviews, openThreads, lateReviewer }) {
  if (labels.includes(PR_TRIAGE_LABEL)) {
    return `A maintainer triages this PR first and removes ${PR_TRIAGE_LABEL}`;
  }
  if (checkRuns.some((run) => run.app?.slug === CODERABBIT_APP && run.status !== "completed")) {
    return "CodeRabbit is still reviewing";
  }
  const rejecting = rejectingReviewers(reviews);
  if (rejecting.length > 0) return `Changes requested by ${rejecting.join(", ")}`;
  if (openThreads > 0) return `${openThreads} unresolved review thread(s)`;
  if (lateReviewer) return `New review by ${lateReviewer}: read it, then mark the PR ready again`;
  return undefined;
}

async function countOpenThreads(github, variables) {
  let open = 0;
  let cursor = null;
  do {
    const { repository } = await github.graphql(THREADS, { ...variables, cursor });
    const { nodes, pageInfo } = repository.pullRequest.reviewThreads;
    open += nodes.filter((thread) => !thread.isResolved).length;
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
  return open;
}

// Runs are not serialized: a queued run would cancel a pending one, and a cancelled push run would
// leave the label on new commits. Each run reads the PR's current state instead. Every run that
// takes the label away does so before it sets its status, so every success or pending is checked
// against the label once more after it is set.
async function run({ github, context }) {
  const { owner, repo } = context.repo;
  const target_url = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
  const setStatus = (sha, state, description) =>
    github.rest.repos.createCommitStatus({
      owner,
      repo,
      sha,
      state,
      context: STATUS_CONTEXT,
      // GitHub rejects longer descriptions.
      description: description.slice(0, 140),
      target_url,
    });

  // The PR was ready when it entered the queue, and a push takes it out again.
  if (context.eventName === "merge_group") {
    await setStatus(context.payload.merge_group.head_sha, "success", "Checked on the PR");
    return;
  }

  const pull_number = context.payload.pull_request.number;
  const readPull = async () => {
    const { data } = await github.rest.pulls.get({ owner, repo, pull_number });
    return { sha: data.head.sha, labels: data.labels.map((label) => label.name) };
  };
  const unlabel = () =>
    github.rest.issues
      .removeLabel({ owner, repo, issue_number: pull_number, name: MERGE_READY_LABEL })
      .catch((error) => {
        if (error.status !== 404) throw error;
      });
  const notReady = (sha) =>
    setStatus(sha, "pending", `Add ${MERGE_READY_LABEL} once every review is read`);

  const sha = context.payload.pull_request.head.sha;
  try {
    const pull = await readPull();
    // A run for an older head would carry its label or review over to unread commits, or strip a
    // label set for the new head. Every new head brings its own synchronize run.
    if (pull.sha !== sha) return;
    const { action, review } = context.payload;
    // A reopened PR may carry commits pushed while it was closed.
    if (["opened", "reopened", "synchronize"].includes(action)) {
      if (pull.labels.includes(MERGE_READY_LABEL)) await unlabel();
      await notReady(sha);
      return;
    }
    // A bot's reply in a thread arrives as a review without a body; only a real review counts.
    const eventReviewer =
      action === "submitted" && review?.user?.type === "Bot" && review.body?.trim()
        ? review.user.login
        : undefined;

    // Returns the label state to settle again when it flipped meanwhile, else undefined.
    const settle = async (labels, lateReviewer) => {
      let labelled = labels.includes(MERGE_READY_LABEL);
      if (labelled) {
        const [checkRuns, reviews, openThreads] = await Promise.all([
          github.paginate(github.rest.checks.listForRef, {
            owner,
            repo,
            ref: sha,
            per_page: 100,
          }),
          github.paginate(github.rest.pulls.listReviews, {
            owner,
            repo,
            pull_number,
            per_page: 100,
          }),
          countOpenThreads(github, { owner, repo, number: pull_number }),
        ]);
        const reason = refusal({ labels, checkRuns, reviews, openThreads, lateReviewer });
        if (reason) {
          await unlabel();
          labelled = false;
          await setStatus(sha, "failure", reason);
        } else {
          await setStatus(sha, "success", `Marked ready with ${MERGE_READY_LABEL}`);
        }
      } else {
        await notReady(sha);
      }
      // Whichever status was written last must match the label now. A newer push is the push
      // run's to report.
      const now = await readPull();
      return now.sha === sha && now.labels.includes(MERGE_READY_LABEL) !== labelled
        ? now.labels
        : undefined;
    };
    // Only the first pass belongs to the event's own review: a label added later is newer.
    let labels = await settle(pull.labels, eventReviewer);
    while (labels) labels = await settle(labels);
  } catch (error) {
    // Otherwise an earlier success on this commit would stay in effect.
    await setStatus(sha, "error", "Could not check the PR; rerun this job");
    throw error;
  }
}

module.exports = {
  MERGE_READY_LABEL,
  PR_TRIAGE_LABEL,
  STATUS_CONTEXT,
  refusal,
  run,
};
