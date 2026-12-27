// Read the original build and first provision from the same verified request.
// A later push or a partially created stage cannot use this review.
import { isDeepStrictEqual } from "node:util";
import { previewCallbackOriginFingerprint } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { isInitialProvisionPlan } from "../../../../.github/actions/workspace-backend-preview/initial-provision.mjs";
import { isString, refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { checkProjectQueueAccess } from "../../../../.github/actions/workspace-backend-preview/project-grants.mjs";
import { previewDeploymentBindingReader } from "../../../../.github/actions/workspace-backend-preview/provider-discovery.mjs";
import { prepareOriginalFirstDeployment } from "./plan-preview-request.mjs";

const initialBuildStates = new Set([
  "build-record-required",
  "repository-required",
  "image-required",
]);

// Advisory only: positively verify an original first deployment's recorded
// binding on this head, then delegate to the controller's live-reviewed check.
async function inspectInitialBuild(input) {
  const original = await prepareOriginalFirstDeployment(input);
  if (original.outcome) return original.outcome;
  const { demand, originalDeployment, stillPinned } = original.context;
  const inspected = await demand.controller.inspectInitialBuild(() =>
    stillPinned(originalDeployment)
  );
  if (inspected?.state === "refused" && isString(inspected.reason)) {
    return refuse(inspected.reason);
  }
  if (!initialBuildStates.has(inspected?.state)) {
    return refuse("initial-build-unverified");
  }
  return { state: inspected.state };
}

// Advisory only: verify a published first image on an empty stage ready for
// initial creation, then recheck deployment history, binding, approval,
// human review, lease and demand before returning.
async function inspectInitialProvision(input) {
  const original = await prepareOriginalFirstDeployment(input);
  if (original.outcome) return original.outcome;
  const { snapshot, demand, desired, existingApproval, samePair,
    originalDeployment, stillPinned, stillReviewed } = original.context;
  const { controller, scope } = demand;

  const rollout = await controller.planRollout();
  if (rollout?.state === "refused" && isString(rollout.reason)) {
    return refuse(rollout.reason);
  }
  if (rollout?.state === "repository-required") {
    return refuse("repository-required");
  }
  if (rollout?.state !== "planned") {
    return refuse("initial-provision-unverified");
  }
  if (rollout.action !== "provision") {
    return refuse("provision-not-required");
  }
  if (!isInitialProvisionPlan(rollout, desired)) {
    return refuse("stage-not-initial");
  }
  if (
    rollout.deployment_id !== existingApproval.vercel_deployment_id ||
    rollout.database_branch_id !== existingApproval.neon_branch_id
  ) {
    return refuse("approval-unverified");
  }

  const blocked = await checkProjectQueueAccess(scope);
  if (blocked) return blocked;

  const prepared = await controller.prepareProvision(rollout);
  if (prepared?.state === "refused" && isString(prepared.reason)) {
    return refuse(prepared.reason);
  }
  if (prepared?.state !== "prepared") {
    return refuse("initial-provision-unverified");
  }
  if (
    prepared.action !== "create" ||
    !isDeepStrictEqual(prepared.approval, existingApproval) ||
    !isDeepStrictEqual(prepared.rollout, rollout)
  ) {
    return refuse("stage-not-initial");
  }

  const rechecked = await controller.recheckProvision(prepared);
  if (rechecked?.state === "refused" && isString(rechecked.reason)) {
    return refuse(rechecked.reason);
  }
  if (rechecked?.state !== "unchanged") {
    return refuse("initial-provision-unverified");
  }

  const changed = await checkProjectQueueAccess(scope);
  if (changed) return changed;

  // Recheck the original deployment and request history before the final
  // live binding, approval, human review, lease and demand checks.
  if (!(await stillPinned(originalDeployment))) {
    return refuse("plan-stale");
  }

  const discover = previewDeploymentBindingReader({
    credentials: snapshot.credentials,
    neonProjectId: snapshot.neonProjectId,
    request: snapshot.request,
  });
  if (!discover) return refuse("checkpoint-stale");
  const binding = await discover(desired);
  if (
    !binding ||
    binding.vercel_deployment_id !== prepared.approval.vercel_deployment_id ||
    binding.neon_branch_id !== prepared.approval.neon_branch_id ||
    binding.neon_project_id !== snapshot.neonProjectId ||
    binding.database_endpoint !== prepared.writerEndpoint ||
    previewCallbackOriginFingerprint(binding.deployment_origin) !==
      prepared.callback?.originDigest
  ) {
    return refuse("checkpoint-stale");
  }
  if (!(await stillReviewed(samePair))) return refuse("checkpoint-stale");
  return { state: "initial-provision-required" };
}

export const reviewInitialPreviewBuild = (input) =>
  inspectInitialBuild(input).catch(() => refuse("initial-build-unverified"));

export const reviewInitialPreviewProvision = (input) =>
  inspectInitialProvision(input).catch(() => refuse("initial-provision-unverified"));
