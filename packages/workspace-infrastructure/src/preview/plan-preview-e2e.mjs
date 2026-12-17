// Advice only. No status, dispatch or migration, even when everything is ready.
// The caller supplies protected readers, never coverage or a serialized target.
import { isDeepStrictEqual } from "node:util";
import { unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { planPreviewCoverage } from "../../../../.github/actions/workspace-backend-preview/preview-flow-coverage.mjs";
import { readPreviewRunHistory } from "../../../../.github/actions/workspace-backend-preview/preview-run-history.mjs";
import { readPreviewStatusOwner } from "../../../../.github/actions/workspace-backend-preview/preview-status-owner.mjs";
import { readProbedPreview } from "./probed-preview.mjs";

const unverified = () => unknown("coverage-unverified");

async function inspectCoverage(proof, workflowId) {
  const { generation, demand, context, publication, stillPublished } = proof;
  const { requested, scope, stillRequested } = demand;
  const { request, credentials } = context;
  const githubToken = credentials.GH_TOKEN;
  const owner = () => readPreviewStatusOwner({ desired: scope.desired, request, githubToken });
  const first = await owner();
  if (!first || !stillRequested()) return;
  if (first === "shared") return { state: "blocked", reason: "shared-head" };
  const target = {
    environment_id: publication.claim.environment_id, pr_number: String(requested.pr_number),
    head_sha: requested.head_sha, deployment_id: publication.target.expected.rollout.deployment_id,
    generation,
  };
  const read = () => readPreviewRunHistory({
    target, workflowId, workflowSha: publication.claim.workflow_sha,
    created: publication.target.created.createTime, githubToken, request,
  });
  const runs = await read();
  if (!runs || !await stillPublished() || !isDeepStrictEqual(runs, await read()) ||
      await owner() !== "unique" || !stillRequested() || !await stillPublished()) return;
  return planPreviewCoverage({ target, flows: requested.flows, runs });
}

export async function planRequestedPreviewE2E(input) {
  try {
    const { e2eWorkflowId } = input;
    const proof = await readProbedPreview(input);
    if (!proof || proof.state === "skipped") return proof ?? unverified();
    if (!proof.demand.requested.run_e2e) return { state: "preview-only" };
    const plan = await inspectCoverage(proof, e2eWorkflowId);
    return plan && plan.state !== "unknown" ? plan : unverified();
  } catch {
    return unverified();
  }
}
