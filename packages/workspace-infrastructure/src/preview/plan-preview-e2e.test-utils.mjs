import assert from "node:assert/strict";
import { previewEnvironmentId } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { initialVersionTime } from "../../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs";
import { accessToken, timedRecordWorld } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { runHistory } from "../../../../.github/actions/workspace-backend-preview/preview-run-history.test-utils.mjs";
import { repositoryId, repository } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { connectionsFor, migrationFixture } from "./verify-preview-migration.test-utils.mjs";
import { verifyPreviewMigration } from "./verify-preview-migration.mjs";

const planJournalToken = "synthetic-plan-journal";

export async function publishedFlows(sample) {
  const {pr, options} = sample;
  pr.user.type = "User";
  const evidence = await verifyPreviewMigration({...options, ...connectionsFor(pr.number)});
  assert.equal(evidence.state, "verified");
  const pr_number = String(pr.number);
  const target = {
    pr_number, environment_id: previewEnvironmentId({repositoryId, prNumber:pr_number}),
    head_sha: evidence.head_sha, deployment_id: evidence.deployment_id, generation: evidence.generation,
  };
  const main = options.env.GITHUB_WORKFLOW_SHA;
  const history = runHistory(target, main, options.credentials.GH_TOKEN, initialVersionTime);
  const journal = timedRecordWorld();
  const root = "/repos/" + repository + "/";
  const owners = [pr];
  const commits = [];
  const hooks = {};
  const request = async (target,init) => {
    const url = new URL(target);
    if (init.headers?.Authorization === "Bearer " + planJournalToken) {
      assert.equal(url.host, "storage.googleapis.com");
      assert.equal(init.method, "GET");
      return journal.request(target, {
        ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken },
      });
    }
    if (url.hostname === "api.github.com") {
      const path = url.pathname.slice(root.length);
      if (path === "commits/" + evidence.head_sha + "/pulls") {
        assert.equal(init.method,"GET");
        assert.equal(url.search,"?per_page=100");
        commits.push(path);
        return await hooks.owners?.(commits.length) ?? Response.json(owners);
      }
      const run = /^actions\/runs\/([1-9][0-9]*)(?:\/|$)/.exec(path);
      if (/^actions\/workflows\/(?:987|workspace-e2e\.yml)(?:\/|$)/.test(path) ||
          (run && history.records.some(record => String(record.run.id) === run[1]))) {
        return history.input.request(target, init);
      }
      assert.ok(!path.startsWith("statuses/") && !path.startsWith("commits/"));
    }
    return options.request(target,init);
  };
  const input = {...options, request, e2eWorkflowId:history.input.workflowId, dispatchJournalToken: planJournalToken};
  delete input.direct;
  delete input.pooled;
  return { input, target, history, pr, owners, commits, hooks, sample };
}

export async function requestedFlows() {
  const {start,mock} = migrationFixture();
  const first = await publishedFlows(await start(1));
  return {...first,mock};
}
