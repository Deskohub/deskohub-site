// Read-only advisory check for a fresh human-reviewed job after
// `inspectPreviewDeliveryStep` returns `review-registry`, through deployment
// retirement and approval release. Uses only strict phase-scoped reader inputs
// and the existing retirement/release verifiers. Never writes, authorizes,
// removes or releases, and never reads deployment settings beyond the existing
// verified callbacks.
import { isDeepStrictEqual } from "node:util";
import { verifyReleasedPreview } from "./approval-release-controller.mjs";
import { inspectApprovalRelease } from "./approval-release-inventory.mjs";
import { readApprovalRelease, unusedApprovalRelease } from "./approval-release-journal.mjs";
import { sampleClosedDrain } from "./closure-controller.mjs";
import { sameHistory } from "./delivery-controller.mjs";
import {
  inspectDeploymentProgress,
  verifyPreviewDeploymentsRemoved,
} from "./deployment-retirement-controller.mjs";
import { closureSummary, drainReviewOutcomes } from "./drain-review-outcomes.mjs";
import { cleanupReviewInput } from "./preview-review-input.mjs";
import {
  verifiedCloudRemoval,
  verifiedRegistryCandidate,
} from "./registry-retirement-controller.mjs";

const { unverified, safeAlert, safeWait, integrationWait } = drainReviewOutcomes("cleanup-step-unverified");

const closureOf = snapshot =>
  snapshot?.state === "planned" && snapshot.plan?.remove?.length === 0
    ? closureSummary(snapshot.closure)
    : undefined;

const candidateObservation = ({ snapshot, queues, progress, target, stage, scope, permission }) => ({
  snapshot,
  queues,
  progress,
  target,
  stage,
  permission,
  approval: scope.approval,
  publication: scope.publication,
  installation: scope.installation,
  stopTarget: scope.stopTarget,
});

const cloudObservation = ({ snapshot, queues, progress, scope }) => ({
  snapshot,
  queues,
  progress,
  approval: scope.approval,
  publication: scope.publication,
  installation: scope.installation,
  stopTarget: scope.stopTarget,
});

const deploymentObservation = ({ cloud, progress, permission }) => ({
  cloud: cloudObservation(cloud),
  progress,
  permission,
});

const releaseJournal = ({ env, request, approvalReleaseAccessToken }) => ({
  prNumber: env.PR_NUMBER,
  headSha: env.HEAD_SHA,
  request,
  accessToken: approvalReleaseAccessToken,
});

async function verifyRegistryCandidate(context, snapshot, before, closure) {
  if (before.stage.record !== undefined) return unverified();
  const middle = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(snapshot, middle)) return safeAlert(middle);
  const again = await verifiedRegistryCandidate(context, middle);
  const after = await sampleClosedDrain(context);
  if (
    !again ||
    again.stage.record !== undefined ||
    !isDeepStrictEqual(candidateObservation(before), candidateObservation(again)) ||
    !isDeepStrictEqual(snapshot, after)
  ) {
    return safeAlert(after);
  }
  if (!(await again.scope.verify(again.target.expected, () => sameHistory(again)))) {
    return safeAlert(await sampleClosedDrain(context));
  }
  return { state: "retire-registry", ...closure };
}

async function verifyCloudRemoval(context, snapshot, cloud, closure) {
  const middle = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(snapshot, middle)) return safeAlert(middle);
  const again = await verifiedCloudRemoval(context, middle);
  const after = await sampleClosedDrain(context);
  if (
    !again ||
    !isDeepStrictEqual(cloudObservation(cloud), cloudObservation(again)) ||
    !isDeepStrictEqual(snapshot, after)
  ) {
    return safeAlert(after);
  }
  if (!(await again.scope.stillCurrent())) {
    return safeAlert(await sampleClosedDrain(context));
  }
  return { state: "cloud-removed", ...closure };
}

async function inspectRegistry(context) {
  const snapshot = await sampleClosedDrain(context);
  if (snapshot.state === "alert") return safeAlert(snapshot);
  if (snapshot.state === "wait") return safeWait(snapshot);
  const closure = closureOf(snapshot);
  if (!closure) return unverified();
  const candidate = await verifiedRegistryCandidate(context, snapshot);
  if (candidate) return verifyRegistryCandidate(context, snapshot, candidate, closure);
  const cloud = await verifiedCloudRemoval(context, snapshot);
  if (cloud) return verifyCloudRemoval(context, snapshot, cloud, closure);
  return safeAlert(await sampleClosedDrain(context));
}

async function verifyNextDeployment(context, snapshot, before, closure) {
  const middle = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(snapshot, middle)) return safeAlert(middle);
  const cloud = await verifiedCloudRemoval(context, middle);
  const again = cloud && (await inspectDeploymentProgress(cloud));
  const after = await sampleClosedDrain(context);
  if (
    !again ||
    !isDeepStrictEqual(deploymentObservation(before), deploymentObservation(again)) ||
    !isDeepStrictEqual(snapshot, after)
  ) {
    return safeAlert(after);
  }
  if (!(await again.cloud.scope.stillCurrent())) {
    return safeAlert(await sampleClosedDrain(context));
  }
  return { state: "retire-deployment", ...closure };
}

async function verifyDeploymentsRemoved(context, snapshot, closure) {
  const result = await verifyPreviewDeploymentsRemoved(context);
  if (result.state === "alert") return safeAlert(result);
  if (
    result.state !== "deployments-removed" ||
    result.merged !== closure.merged ||
    result.database !== closure.database
  ) {
    return safeAlert(await sampleClosedDrain(context));
  }
  const after = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(snapshot, after)) return safeAlert(after);
  return { state: "deployments-removed", ...closure };
}

async function inspectDeployments(context) {
  const snapshot = await sampleClosedDrain(context);
  if (snapshot.state === "alert") return safeAlert(snapshot);
  if (snapshot.state === "wait") return safeWait(snapshot);
  const closure = closureOf(snapshot);
  if (!closure) return unverified();
  const cloud = await verifiedCloudRemoval(context, snapshot);
  const before = cloud && (await inspectDeploymentProgress(cloud));
  if (!before) return safeAlert(await sampleClosedDrain(context));
  if (before.progress.plan && before.progress.deployments.length === 0) {
    return verifyDeploymentsRemoved(context, snapshot, closure);
  }
  return verifyNextDeployment(context, snapshot, before, closure);
}

async function verifyReleased(context) {
  const result = await verifyReleasedPreview(context);
  if (result.state === "alert") return safeAlert(result);
  if (
    result.state === "cleanup-verified" &&
    typeof result.merged === "boolean" &&
    result.database === "absent"
  ) {
    return { state: "cleanup-verified", merged: result.merged, database: "absent" };
  }
  return safeAlert(await sampleClosedDrain(context));
}

async function verifyIntegrationWait(context, journal, before) {
  const waited = integrationWait(before);
  if (waited.state !== "wait" || waited.database !== "present") return unverified();
  const deployments = await verifyPreviewDeploymentsRemoved(context);
  if (deployments.state === "alert") return safeAlert(deployments);
  if (
    deployments.state !== "deployments-removed" ||
    deployments.merged !== waited.merged ||
    deployments.database !== "present"
  ) {
    return safeAlert(await sampleClosedDrain(context));
  }
  const after = await inspectApprovalRelease(context);
  if (after?.state === "alert") return safeAlert(after);
  if (!isDeepStrictEqual(before, after) || !(await unusedApprovalRelease(journal))) {
    return safeAlert(await sampleClosedDrain(context));
  }
  return waited;
}

async function verifyReleaseReady(context, journal, before) {
  const completedAt = Date.parse(before.completedAt);
  if (
    !Number.isFinite(completedAt) ||
    completedAt > Date.now() ||
    typeof before.permission?.merged !== "boolean" ||
    before.permission?.database !== "absent"
  ) {
    return unverified();
  }
  const after = await inspectApprovalRelease(context);
  if (after?.state === "alert") return safeAlert(after);
  if (
    !after?.permission ||
    !isDeepStrictEqual(before.snapshot, after.snapshot) ||
    !isDeepStrictEqual(before.permission, after.permission) ||
    before.completedAt !== after.completedAt ||
    !(await unusedApprovalRelease(journal)) ||
    !(await after.scope.stillCurrent())
  ) {
    return safeAlert(await sampleClosedDrain(context));
  }
  return { state: "release-approval", merged: after.permission.merged, database: "absent" };
}

async function inspectRelease(context) {
  const journal = releaseJournal(context);
  const seal = await readApprovalRelease(journal);
  if (seal) return verifyReleased(context);
  const before = await inspectApprovalRelease(context);
  if (before?.state === "alert") return safeAlert(before);
  if (!before || !(await unusedApprovalRelease(journal))) {
    return safeAlert(await sampleClosedDrain(context));
  }
  if (!before.permission) return verifyIntegrationWait(context, journal, before);
  return verifyReleaseReady(context, journal, before);
}

const phaseInspectors = {
  registry: inspectRegistry,
  deployments: inspectDeployments,
  release: inspectRelease,
};

async function inspect(input) {
  const parsed = cleanupReviewInput(input);
  if (!parsed) return unverified();
  const { phase, ...context } = parsed;
  return phaseInspectors[phase](context);
}

export const inspectPreviewCleanupStep = (input) => inspect(input).catch(unverified);
