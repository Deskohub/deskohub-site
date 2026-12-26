// A deployment can provision a database through the integration. A missing
// approval or a failed discovery is never evidence that a name is unused.
import { isDeepStrictEqual } from "node:util";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { confirmedDeployment } from "./confirmed-deployment.mjs";
import { deploymentConfirmationVersions, deploymentRequestVersions } from "./record-storage-history.mjs";
import { readPreviewApprovalRecord } from "./approval-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { readClosedDeploymentInventory, readUpdatedDeploymentInventory } from "./closed-deployment-inventory.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { previousPreview } from "./preview-change-binding.mjs";
import { outgoingPublication, unusedRollout } from "./published-preview.mjs";
import { copyRolloutHistory } from "./rollout-history.mjs";
import { verifyUnusedPreviewBranch } from "./discover-neon.mjs";
import { verifyNoDeploymentForHead } from "./discover-vercel.mjs";
import { readPreviewDeploymentProject } from "./preview-deployment-request.mjs";
import { readStatusPreviewPr } from "./preview-pr.mjs";
import { isEmptyPreviewStages } from "./preview-state.mjs";
import { unusedRecordKey } from "./record-storage-write.mjs";
import { observeBranchDeployments, pageSize } from "./vercel-branch-deployments.mjs";

async function firstDeployment(input, desired, project) {
  const { sandboxAccessToken: accessToken, request, neonProjectId: projectId, credentials } = input;
  const key = buildRecordKey(desired.environment_id);
  if (await observeBranchDeployments(project) !== "absent" ||
      !await verifyUnusedPreviewBranch({ desired, projectId, accessToken: credentials.NEON_API_KEY, request }) ||
      !await unusedRecordKey({ key, accessToken, request }) ||
      !await isEmptyPreviewStages({ desired, accessToken, request })) return;
  return { kind: "initial", heads: [] };
}

async function beforePush(input, project, approval, record, stillCurrent) {
  const incoming = project.desired;
  const desired = previousPreview(approval, incoming, input.neonProjectId);
  if (!desired) return;
  const serving = await outgoingPublication(input, { desired, incoming, approval, record, stillCurrent });
  if (!serving) return;
  const { publication, target } = serving;
  const { rollout, writerEndpoint } = target.expected;
  const outgoing = {
    head_sha: approval.head_sha, deployment_id: approval.vercel_deployment_id,
    image_digest: rollout.image_digest, database_branch_id: approval.neon_branch_id,
    writer_endpoint: writerEndpoint, callback_origin_digest: target.expected.callbackOriginDigest,
  };
  const heads = copyRolloutHistory([...(publication?.history ?? []), outgoing], incoming.version.head_sha);
  if (!heads) return;
  const source = { ...project, desired, approval };
  const inventory = publication
    ? await readUpdatedDeploymentInventory(source, publication.history)
    : await readClosedDeploymentInventory(source);
  if (inventory?.approved !== "present" || inventory.deployments.length >= pageSize) return;
  const known = new Map(heads.map(head => [head.deployment_id, head.head_sha]));
  if (inventory.deployments.some(item => item.state !== "READY" || known.get(item.id) !== item.head)) return;
  return {
    kind: "push", heads: heads.map(head => [head.head_sha, head.deployment_id]),
    previous: outgoing.head_sha, deployment: outgoing.deployment_id,
    build: rollout.build_generation, verified: evidenceDigest({ serving, inventory }),
  };
}

// Previously published heads can predate the request journal. Every intent
// that does exist must belong to one of them, or to this exact operation.
async function requestHistory(input, desired, prior, stored) {
  const { deploymentRequestToken: accessToken, request, workflowId } = input;
  const versions = await deploymentRequestVersions(request, accessToken, desired.environment_id);
  if (!versions) return;
  if (stored) {
    const head = desired.version.head_sha;
    if (versions.get(head) !== stored.generation) return;
    versions.delete(head);
  }
  const confirmations = await deploymentConfirmationVersions(request, accessToken, desired.environment_id);
  if (confirmations?.size !== versions.size) return;
  const known = new Map(prior.heads);
  const confirmed = [];
  for (const [head, generation] of versions) {
    if (!known.has(head) || !confirmations.has(head)) return;
    const previous = desiredPreviewEnvironment({
      repository_id: desired.resources.repository_id, pr_number: desired.resources.pr_number,
      head_ref: desired.branch.head_ref, head_sha: head,
    });
    const pair = await confirmedDeployment({ desired: previous, request, accessToken }, workflowId);
    if (pair?.requested.generation !== generation ||
        pair.confirmed.generation !== confirmations.get(head) ||
        pair.confirmed.entry.deployment_id !== known.get(head)) return;
    confirmed.push([head, generation, evidenceDigest(pair)]);
  }
  return confirmed;
}

export async function deploymentPrerequisites(input, desired, metadataToken, authorized, stored) {
  const { credentials, approvalAccessToken, request } = input;
  const project = { desired, accessToken: metadataToken, request };
  const eligible = () => readStatusPreviewPr({ desired, githubToken: credentials.GH_TOKEN, request });
  const ledger = () => readPreviewApprovalRecord({ accessToken: approvalAccessToken, request });
  if (!await eligible()) return;
  const record = await ledger();
  const number = desired.resources.pr_number;
  if (!record || record.approvals.some(row => row.head_ref === desired.branch.head_ref && row.pr_number !== number)) return;
  const current = async () => await eligible() && isDeepStrictEqual(record, await ledger()) && await authorized();
  if (!await readPreviewDeploymentProject(project) || !await unusedRollout(input, desired)) return;
  const approval = record.approvals.find(row => row.pr_number === number);
  const prior = approval
    ? await beforePush(input, project, approval, record, current)
    : await firstDeployment(input, desired, project);
  if (!prior) return;
  const history = await requestHistory(input, desired, prior, stored);
  if (!history || !await verifyNoDeploymentForHead({ desired, credentials, request }) ||
      !await readPreviewDeploymentProject(project) || !await current()) return;
  return { record, prior: { ...prior, history }, current };
}
