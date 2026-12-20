// One synthetic PR pushed after its first publication. Two same-commit PRs
// are published from nothing through one shared approval ledger; PR 1 then
// moves to a new head and every later step reads only what an earlier step
// of this journey wrote. Nothing is pre-seeded or recreated, and nothing
// reaches a real provider.
import assert from "node:assert/strict";
import { integrationDeploymentId } from "../../../../.github/actions/workspace-backend-preview/first-deployment-lifecycle.test-utils.mjs";
import { sha } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { publishPreviewPair } from "./first-preview-publication.test-utils.mjs";
import { createRequestedFrontend, prepareFrontendRequest } from "./request-preview-deployment.mjs";
import { requestForPush } from "./request-preview-deployment.test-utils.mjs";
import { changeFixture } from "./preview-change.test-utils.mjs";
import { drainServingPreview } from "./preview-change-handoff.test-utils.mjs";
import { afterMoves } from "./reopen-updated-preview.test-utils.mjs";
import { reopenUpdatedPreview } from "./reopen-updated-preview.mjs";

const reopeningSteps = ["api-access", "frontend-access", "publishing"];

const approvalOf = (journey, number) =>
  journey.approvals().approvals.find((row) => row.pr_number === String(number));

/** Keep both original publications in place while pushing the first branch. */
export async function pushFirstPreview({ original, sibling, published }, head = sha("b")) {
  const trace = ["published"];
  const siblingApproval = approvalOf(sibling, 2);
  const versionsBeforePush = original.ledger.versions.length;
  const run = original.publication.provisioned;

  // GitHub moves PR 1 to `head`; the reviewed request creates its frontend.
  const deploymentId = integrationDeploymentId(1, head);
  const previous = original.world.deployments.get(original.deploymentId);
  const before = structuredClone(previous);
  const request = requestForPush(original.suite, run.options, head, 1, original.journal);
  assert.deepEqual(previous, before);
  request.hooks.deploymentId = deploymentId;
  const proposal = await prepareFrontendRequest(request.options);
  assert.equal(proposal.state, "proposed", proposal.reason);
  request.reviews[0] = proposal.comment;
  assert.deepEqual(await createRequestedFrontend(request.submit), { state: "requested", deployment_id: deploymentId });
  trace.push("frontend-requested");
  const created = original.world.deployments.get(deploymentId);
  const integrated = original.integrate({ deploymentId });
  assert.equal(integrated.vercel_deployment_id, deploymentId);
  trace.push("integrated");

  const { mock, suite } = { mock: original.sandbox, suite: original.suite };
  const changed = await changeFixture({ mock, suite }).change(run, head, deploymentId, integrated);
  trace.push("change-prepared");
  // The change, build and rollout records share the request's journal.
  const current = { ...changed, mock, suite, approvalLedger: original.ledger, journals: original.journal };
  await drainServingPreview(current);
  trace.push("frontend-withdrawn", "api-closed", "queues-revoked");

  // The handoff and build assert their own answers; the moves leave one
  // patch per role in rollout order.
  const reopening = await afterMoves(current);
  trace.push("change-approved", "build-published");
  for (const { role } of reopening.patches) trace.push("service-updated:" + role);
  for (const step of reopeningSteps) {
    assert.deepEqual(await reopenUpdatedPreview(reopening.options), { state: "access-restored", step });
    trace.push("access-restored:" + step);
  }
  return {
    original, sibling, head, trace, siblingApproval, versionsBeforePush,
    siblingGeneration: published[1].observed.generation,
    pushed: { deploymentId, created, request, current, reopening },
  };
}


export async function pushedFirstPreview(head) {
  return pushFirstPreview(await publishPreviewPair(), head);
}
