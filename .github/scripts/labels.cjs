// Deletes only a renamed label whose new name already exists, so GitHub's defaults and hand-made
// labels survive. Adapted from T3 Code's label sync steps in pr-vouch.yml, pr-size.yml and
// issue-labels.yml (MIT).
const fs = require("node:fs");
const path = require("node:path");

const LABELS_PATH = path.join(__dirname, "..", "labels.json");

function readLabels() {
  return JSON.parse(fs.readFileSync(LABELS_PATH, "utf8"));
}

async function getLabel({ github, context }, name) {
  try {
    return (await github.rest.issues.getLabel({ ...context.repo, name })).data;
  } catch (error) {
    if (error.status !== 404) throw error;
    return undefined;
  }
}

async function sync({ github, context, core, labels = readLabels() }) {
  for (const { from, ...label } of labels) {
    const existing = await getLabel({ github, context }, label.name);
    const old = from === undefined ? undefined : await getLabel({ github, context }, from);
    // Label names are case-insensitive, so a case-only rename finds the same label twice.
    if (old && existing?.id !== old.id) {
      if (existing) {
        // Something created the new name first, such as pr-size.cjs adding a label on a PR.
        await github.rest.issues.deleteLabel({ ...context.repo, name: old.name });
        core.info(`deleted ${old.name}, since ${label.name} already exists`);
      } else {
        await github.rest.issues.updateLabel({
          ...context.repo,
          name: old.name,
          new_name: label.name,
          color: label.color,
          description: label.description,
        });
        core.info(`renamed ${old.name} to ${label.name}`);
        continue;
      }
    }
    if (!existing) {
      await github.rest.issues.createLabel({ ...context.repo, ...label });
      core.info(`created ${label.name}`);
    } else if (
      existing.name !== label.name ||
      existing.color !== label.color ||
      (existing.description ?? "") !== label.description
    ) {
      await github.rest.issues.updateLabel({
        ...context.repo,
        name: existing.name,
        new_name: label.name,
        color: label.color,
        description: label.description,
      });
      core.info(`updated ${label.name}`);
    }
  }
}

module.exports = { readLabels, sync };
