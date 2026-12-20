// The deployment's ability to invoke the API is withdrawn first. Its
// separate reader grant must remain available for the callbacks already
// in flight. These observations never require a surviving deployment URL.
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds,
  previewAdmissionGrants,
  previewDeliveryStep,
  previewPublishingGrants,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewRecordStage, readRecordsDuringEnvironmentApply } from "./deployment-stage.mjs";
import { observePreviewRecordStage } from "./preview-state.mjs";
import { publishedApprovalCovers } from "./publication-approval.mjs";
import { readRetiringInstallation } from "./retiring-deployment-version.mjs";

export function retiringInstallation(input, approvalGeneration) {
  if (!Object.hasOwn(input, "bindingJournalToken")) return;
  return Object.freeze({
    bindingJournalToken: input.bindingJournalToken,
    approvalAccessToken: input.approvalAccessToken,
    approvalGeneration,
  });
}

// Require the approval to have survived unrelated ledger changes. The
// caller separately rechecks the entire live ledger within this operation.
export async function retiringVersion({ reader, installation }, bindings, secret) {
  const { request, desired, accessToken: sandboxAccessToken } = reader;
  const { bindingJournalToken, approvalAccessToken, approvalGeneration } = installation;
  const proof = await readRetiringInstallation({
    desired,
    bindings,
    secret: { createTime: secret.createTime, etag: secret.etag },
    sandboxAccessToken,
    bindingJournalToken,
    request,
  });
  if (
    proof &&
    (await publishedApprovalCovers(
      { request, approvalAccessToken },
      bindings.approval,
      proof.approvalGeneration,
      approvalGeneration
    ))
  )
    return proof;
}

export const includingDeployment = (scope, target) =>
  scope.installation ? { ...target, recordDeployment: target.expected.rollout.deployment_id } : target;

// Alchemy removes the downstream edges from precisely these parent rows
// before asking for the policy write. Its store checks the new generations
// under the lease. No account may be replaced, including a changed parent.
function sameAccounts(observed, stage, action) {
  const prior = stage.foundation.accounts;
  if (!action) return isDeepStrictEqual(prior, observed);
  const delivery = previewDeliveryStep(action);
  const parents = delivery
    ? delivery.rows.flatMap(({ parents }) => parents)
    : action === "queue"
      ? previewPublishingGrants
          .filter((grant) => grant.topic === stage.publishing[0])
          .map((grant) => previewAccountLogicalIds[grant.account])
      : previewAdmissionGrants[action].parents;
  return Object.entries(prior).every(
    ([role, account]) =>
      observed[role]?.uniqueId === account.uniqueId &&
      (observed[role].generation !== account.generation) === parents.includes(previewAccountLogicalIds[role])
  );
}

async function observeRecord(scope, target, stage, read, phase, action) {
  const deploymentId = target.expected.rollout.deployment_id;
  const input = { ...scope.reader, deployments: [{ deploymentId, phase }] };
  const before = await read(input);
  if (!before || !sameAccounts(before.accounts, stage, action)) return;
  const { secret } = before.records[0];
  const proof = await retiringVersion(scope, target.bindings, secret);
  // Only the environment stack owns the account generations. Its grant
  // removal can legitimately rewrite them. The record pins do not move.
  if (proof && isDeepStrictEqual(before, await read(input))) {
    return { deploymentId, secret, version: proof.version, installationDigest: proof.installationDigest };
  }
}

export async function withRetiringRecord(scope, target, stage, phase = "frontend") {
  if (!stage) return;
  if (!scope.installation || phase === null) {
    // The publication reader has already supplied and verified this record
    // separately. Legacy offline exercises must have no installation.
    if ((!scope.installation && target.recordDeployment) || (await observePreviewRecordStage(scope.reader)) === "absent") return stage;
    return;
  }
  const record = await observeRecord(scope, target, stage, readPreviewRecordStage, phase);
  if (record) return { ...stage, record };
}

export async function sameRetiringRecord(scope, target, stage, phase = "frontend") {
  if (!scope.installation || phase === null) return !stage.record && (await observePreviewRecordStage(scope.reader)) === "absent";
  return (
    !!stage.record &&
    isDeepStrictEqual(
      stage.record,
      await observeRecord(scope, target, stage, readRecordsDuringEnvironmentApply, phase, scope.action)
    )
  );
}
