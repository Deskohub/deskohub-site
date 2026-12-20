// Read-only proof, for a later run that has already verified the PR's
// publication and active approval, that the approved deployment's single
// settled frontend record still holds the version its original installer
// confirmed. The caller supplies no claim, deployment, phase or stage: the
// deployment comes only from the approved bindings, and the original claim
// and approval generation only from that deployment's own intent.
import { types } from "node:util";
import {
  buildRecordScope,
  decimalPattern,
} from "../../../../.github/actions/workspace-backend-preview/build-record.mjs";
import { deploymentBindingSource } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-evidence.mjs";
import { readDeploymentBinding } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-journal.mjs";
import { readPreviewRecordStage } from "../../../../.github/actions/workspace-backend-preview/deployment-stage.mjs";
import {
  copyDataFields,
  distinctAccessTokens,
  isPlainData,
  unknown,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { claimKeys } from "../../../../.github/actions/workspace-backend-preview/inventory-scope.mjs";
import { publishedApprovalCovers } from "../../../../.github/actions/workspace-backend-preview/publication-approval.mjs";
import { verifyPreviewRecordVersion } from "./preview-record-installation.mjs";

const blocked = () => unknown("deployment-binding-unverified");
const fields = [
  "desired",
  "bindings",
  "deploymentOrigin",
  "approvalGeneration",
  "sandboxAccessToken",
  "bindingJournalToken",
  "approvalAccessToken",
  "request",
  "stillCurrent",
];

// Copy every field before the first await. Each later check rebuilds its
// own canonical view from this copy, never from the caller's objects.
function snapshot(input) {
  const copy = !types.isProxy(input) && copyDataFields(input, fields);
  if (!copy || !isPlainData(copy.desired) || !isPlainData(copy.bindings)) return;
  const {
    sandboxAccessToken,
    bindingJournalToken,
    approvalAccessToken,
    approvalGeneration,
    request,
    stillCurrent,
  } = copy;
  if (
    !distinctAccessTokens([sandboxAccessToken, bindingJournalToken, approvalAccessToken]) ||
    typeof request !== "function" ||
    typeof stillCurrent !== "function" ||
    typeof copy.deploymentOrigin !== "string" ||
    typeof approvalGeneration !== "string" ||
    !decimalPattern.test(approvalGeneration)
  )
    return;
  const desired = buildRecordScope(copy.desired)?.canonical;
  if (!desired) return;
  // The current run's decision is separate from the original installer's:
  // it never receives the original identity and answers only a literal true.
  const current = async () => (await stillCurrent()) === true;
  return { ...copy, desired, bindings: structuredClone(copy.bindings), current };
}

async function verify(scope) {
  const { desired, bindings, deploymentOrigin, approvalGeneration, request, current } = scope;
  const { sandboxAccessToken, bindingJournalToken, approvalAccessToken } = scope;
  if (!(await current())) return;
  const intent = await readDeploymentBinding({
    desired,
    request,
    accessToken: bindingJournalToken,
    phase: "intent",
  });
  const deploymentId = bindings.approval?.vercel_deployment_id;
  if (!intent || typeof deploymentId !== "string" || intent.entry.vercel_deployment_id !== deploymentId) return;
  const { entry } = intent;
  const installation = {
    desired,
    bindings,
    deploymentOrigin,
    claim: Object.fromEntries(claimKeys.map((key) => [key, entry[key]])),
    approvalGeneration: entry.approval_generation,
    sandboxAccessToken,
    bindingJournalToken,
    request,
    stillCurrent: current,
  };
  // The full proof below repeats this check; it fixes the approved row here.
  const source = deploymentBindingSource({ ...installation, owned: async () => false }, false);
  if (!source) return;
  const { approval } = source.bindings;
  const covered = () =>
    publishedApprovalCovers(
      { approvalAccessToken, request },
      approval,
      entry.approval_generation,
      approvalGeneration
    );
  if (!(await covered())) return;
  const deployments = [{ deploymentId: approval.vercel_deployment_id, phase: "frontend" }];
  const stage = await readPreviewRecordStage({
    desired: source.desired,
    deployments,
    accessToken: sandboxAccessToken,
    request,
  });
  if (!stage) return;
  const proof = await verifyPreviewRecordVersion({ installation, deployments, stage });
  if (proof?.state !== "binding-confirmed" || proof.version !== "1" || !(await covered()) || !(await current()))
    return;
  return Object.freeze({ state: "record-verified", stage, binding_digest: proof.binding_digest, version: "1" });
}

/**
 * Verifies, without writing, that the approved deployment's single settled
 * frontend record still carries its original installation: the pinned
 * original container row, the only version and the journal pair. The
 * approval row must have stayed identical from the intent's generation to
 * `approvalGeneration`, and `stillCurrent()` must answer a fresh literal
 * `true` before, during and after the proof. Resolves to a frozen
 * `{ state: "record-verified", stage, binding_digest, version: "1" }` only
 * on full agreement, otherwise to `unknown("deployment-binding-unverified")`.
 * Missing or partial evidence never stands for a first deployment. Never
 * throws.
 * @param {{ desired: unknown, bindings: unknown, deploymentOrigin: string,
 *   approvalGeneration: string, sandboxAccessToken: string,
 *   bindingJournalToken: string, approvalAccessToken: string,
 *   request: typeof fetch, stillCurrent: () => Promise<unknown> }} input
 */
export async function verifyPublishedRecord(input) {
  try {
    const scope = snapshot(input);
    if (scope) return (await verify(scope)) ?? blocked();
  } catch {
    return blocked();
  }
  return blocked();
}
