import assert from "node:assert/strict";
import { repository } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { evidenceDigest } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { previewRunTargetKey } from "../../../../.github/actions/workspace-backend-preview/preview-run-jobs.mjs";
import { dispatchRequestedPreviewE2E } from "./plan-preview-e2e.mjs";
import { connectionsFor } from "./verify-preview-migration.test-utils.mjs";
import { dispatchFixture } from "./dispatch-preview-e2e.test-utils.mjs";

export async function activeRun(coverage, journal) {
  return await activeFromDispatch(await dispatchFixture(coverage, journal));
}

export async function activeFromDispatch(dispatched) {
  const { options, history, target, posts, sample } = dispatched;
  const { dispatchToken, authorizeDispatch, ...readers } = options;
  assert.equal((await dispatchRequestedPreviewE2E(options)).state, "dispatched");
  const { run } = history.records.at(-1);
  const { candidate, lease } = sample.run;
  const controller = dispatched.controllers.get(options.env.GITHUB_RUN_ID) ?? candidate.run;
  controller.status = "completed";
  controller.conclusion = "success";
  lease.run_id = String(run.id);
  const env = {
    ...readers.env, GITHUB_RUN_ID: String(run.id),
    GITHUB_WORKFLOW_REF: repository + "/.github/workflows/workspace-e2e.yml@refs/heads/main",
  };
  delete env.PR_NUMBER;
  delete env.HEAD_SHA;
  const inputs = structuredClone(posts.at(-1).inputs);
  const verify = {
    ...readers, ...connectionsFor(target.pr_number), env, inputs,
    request: async (target,init) => {
      const url = new URL(target);
      if (url.hostname === "api.github.com" || url.hostname === "storage.googleapis.com") {
        assert.equal(init.method ?? "GET", "GET");
      }
      return readers.request(target,init);
    },
  };
  const expected = () => ({
    state: "verified", flows: inputs.flows,
    proof: evidenceDigest([previewRunTargetKey(target), inputs.flows, run.workflow_id, run.head_sha,
      run.id, run.run_attempt]),
  });
  return { ...dispatched, verify, expected, controller, lease, run };
}
