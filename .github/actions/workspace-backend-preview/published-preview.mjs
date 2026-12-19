// A serving preview must still be the entire deployment the controller
// approved. Keep its credentials, origins and row identities inside the
// protected process. This observation alone authorizes no operation.
import { publishedApprovalCovers } from "./publication-approval.mjs";
import { isDeepStrictEqual } from "node:util";
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewApprovalRecord } from "./approval-record.mjs";
import { preparePreviewBuild } from "./build-controller.mjs";
import { verifyFirstRunResources } from "./cloud-run-residue.mjs";
import { sampleOpenDrain } from "./closure-controller.mjs";
import { observeQueueGrantSnapshot, observeSupersededPreview } from "./closure-inventory.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { resolveClosureTarget } from "./closure-target.mjs";
import { publishedScope } from "./completed-rollout.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { verifyRolloutSources } from "./foundation-controller.mjs";
import { verifyPreviewFrontendFederation } from "./frontend-access.mjs";
import { observeRepositoryImages } from "./image-tags.mjs";
import { distinctAccessTokens } from "./inventory-evidence.mjs";
import { unusedPreviewChange } from "./preview-change-journal.mjs";
import { previewDeploymentBindingReader } from "./provider-discovery.mjs";
import { retirementTarget } from "./queue-retirement-inventory.mjs";
import { readRetiringStage } from "./retiring-stage.mjs";
import { rolloutProgressSteps, unusedRolloutProgress } from "./rollout-progress-journal.mjs";

async function originalDeployment(scope, input, expected) {
  const { reader } = scope;
  const { desired } = reader;
  const images = await observeRepositoryImages(reader);
  const original = [{ tag: desired.version.image_tag, digest: expected.rollout.image_digest }];
  if (images.state !== "present" || !isDeepStrictEqual(images.value.tags, original) ||
      !await verifyFirstRunResources(reader)) return false;
  return unusedRollout(input, desired);
}

export async function unusedRollout(input, desired) {
  const { request, progressAccessToken: accessToken } = input;
  for (const step of rolloutProgressSteps) {
    if (!await unusedRolloutProgress({ desired, request, step, accessToken })) return false;
  }
  return unusedPreviewChange({ desired, request, accessToken: input.changeAccessToken });
}

// Both journal readers are mandatory, even on the first head. Absence of
// the change record must agree with the exact original resources and rows.
async function servingScope(input, context, reader, snapshot) {
  const { approval, stillCurrent } = context;
  const discover = previewDeploymentBindingReader(input);
  if (!discover) return;
  const sources = { context, workflowId: input.workflowId, sandbox: reader, discover };
  const verify = expected => verifyRolloutSources(sources, expected);
  const scope = { reader, approval, stillCurrent, discover, verify };
  const change = { desired: reader.desired, request: reader.request, accessToken: input.changeAccessToken };
  if (!await unusedPreviewChange(change)) return publishedScope(input, scope, snapshot.build);
  return { ...scope, verify: async expected =>
    await originalDeployment(scope, input, expected) && await verify(expected) };
}

// Never accept a serialized rollout. Both the GitHub request and the
// independently observed PR must still match the approved branch and head.
export async function observePublishedPreview(input, demand) {
  const { approvalAccessToken, sandboxAccessToken, changeAccessToken, progressAccessToken, request } = input;
  if (!distinctAccessTokens([approvalAccessToken, sandboxAccessToken, changeAccessToken, progressAccessToken]) ||
      !demand.stillRequested()) return;
  const snapshot = await sampleOpenDrain(input);
  if (snapshot.state !== "planned" || snapshot.plan.remove.length !== previewQueueTopics.length) return;
  const readApprovals = async () => {
    const current = await readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
    if (isDeepStrictEqual(current, snapshot.record)) return current.approvals;
  };
  const context = await preparePreviewBuild({
    ...input, requested: demand.requested, readLease: createLeaseReader(input.connectCoordinator), readApprovals,
  });
  if (context.refusal || !isDeepStrictEqual(context.claim, snapshot.claim) || !demand.stillRequested()) return;
  const checked = await verifiedStack(input, context, demand.scope, snapshot);
  if (!checked || !isDeepStrictEqual(snapshot, await sampleOpenDrain(input)) ||
      !await checked.scope.stillCurrent() || !demand.stillRequested()) return;
  return { target: checked.target, stage: checked.stage, claim: snapshot.claim,
    approvalGeneration: snapshot.record.generation };
}

async function verifiedStack(input, context, reader, snapshot) {
  const scope = await servingScope(input, context, reader, snapshot);
  if (!scope) return;
  const target = await retirementTarget(scope, snapshot.build);
  if (!target) return;
  const stage = await readRetiringStage(scope, target, snapshot, "open", true);
  if (stage && await verifyPreviewFrontendFederation(scope.reader) && await scope.verify(target.expected)) {
    return { scope, target, stage };
  }
}

// Read the same serving resources under the E2E run's own lease. The
// preview-request attempt must already have finished and cannot stand in
// for the new lease holder. This path supplies no build or change authority.
export async function inspectRunPublication(input, desired, generation, stillCurrent) {
  const { approvalAccessToken, sandboxAccessToken, credentials, neonProjectId, request, workflowId } = input;
  const reader = { desired, request, accessToken: sandboxAccessToken };
  const record = await readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
  if (!record || !isDeepStrictEqual(desired, resolveClosureTarget({
    record, prNumber: desired.resources.pr_number, headSha: desired.version.head_sha, neonProjectId,
  }))) return;
  const approval = currentBuildApproval(record.approvals, desired);
  if (!await publishedApprovalCovers(input, approval, generation, record.generation)) return;
  const read = () => observeQueueGrantSnapshot({
    desired, request, workflowId, neonProjectId, expectedRecord: record, approvalAccessToken, sandboxAccessToken,
    githubToken: credentials.GH_TOKEN, neonAccessToken: credentials.NEON_API_KEY, vercelCredentials: credentials,
  });
  const snapshot = await read();
  if (snapshot.state !== "planned" || snapshot.plan.remove.length !== previewQueueTopics.length) return;
  const checked = await verifiedStack(input, { desired, approval, stillCurrent }, reader, snapshot);
  if (!checked || !isDeepStrictEqual(snapshot, await read()) ||
      !await checked.scope.stillCurrent() || !await stillCurrent()) return;
  return { target: checked.target, stage: checked.stage, approvalGeneration: record.generation };
}

// The GitHub head has moved, but the outgoing approval and deployment must
// still describe a complete serving stack. Do not expect a new binding yet.
export async function outgoingPublication(input, { desired, incoming, approval, record, stillCurrent }) {
  const { credentials, approvalAccessToken, sandboxAccessToken, neonProjectId, workflowId, request } = input;
  const reader = { desired, request, accessToken: sandboxAccessToken };
  const read = () => observeSupersededPreview({
    desired, githubToken: credentials.GH_TOKEN, neonAccessToken: credentials.NEON_API_KEY,
    approvalAccessToken, sandboxAccessToken, neonProjectId, workflowId, request, expectedRecord: record,
  }, incoming, "queue");
  const snapshot = await read();
  if (snapshot.state !== "planned" || snapshot.plan.remove.length !== previewQueueTopics.length) return;
  const context = { desired, approval, stillCurrent };
  const checked = await verifiedStack(input, context, reader, snapshot);
  if (!checked || !isDeepStrictEqual(snapshot, await read()) || !await checked.scope.stillCurrent()) return;
  const { scope, target, stage } = checked;
  return { target, stage, publication: scope.publication };
}
