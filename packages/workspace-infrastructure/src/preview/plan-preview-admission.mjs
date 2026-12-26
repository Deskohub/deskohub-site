import { isDeepStrictEqual } from "node:util";
import {
  previewClosedServiceLogicalIds,
  previewFoundationLogicalIds,
  previewFrontendGrantLogicalId,
  previewInitialServiceLogicalIds,
  previewPublishingLogicalIds,
  previewQueueTopics,
} from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { sampleOpenAdmission } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { publishedScope } from "../../../../.github/actions/workspace-backend-preview/completed-rollout.mjs";
import { unusedClosureDrain } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.mjs";
import {
  hasStringFields,
  sameDistinctValues,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { admissionReviewInput } from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import {
  generationPattern,
  listObjects,
  previewStagePrefix,
} from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { openAdmissionReadScope } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-controller.mjs";
import { retirementTarget } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { readRetiringStage } from "../../../../.github/actions/workspace-backend-preview/retiring-stage.mjs";

import { drainReviewOutcomes } from "../../../../.github/actions/workspace-backend-preview/drain-review-outcomes.mjs";

const { unverified, safeAlert } = drainReviewOutcomes("admission-unverified");

const safeWait = (sample) =>
  sample?.state === "wait" &&
  sample.reason === "build-owned" &&
  sample.database === "present"
    ? { state: "wait", reason: "build-owned" }
    : unverified();

const openAdmissionRows = Object.freeze([
  ...previewFoundationLogicalIds,
  ...previewInitialServiceLogicalIds,
  ...previewPublishingLogicalIds,
]);
const frontendWithdrawnRows = Object.freeze(
  openAdmissionRows.filter((id) => id !== previewFrontendGrantLogicalId),
);
const apiClosedRows = Object.freeze([
  ...previewFoundationLogicalIds,
  ...previewClosedServiceLogicalIds,
  ...previewPublishingLogicalIds,
]);

const nextReviewByAdmission = Object.freeze({
  open: "withdraw-frontend",
  "frontend-withdrawn": "close-api",
  "api-closed": "review-drain",
});

// Select the admission stage solely from one complete, valid listing of the
// environment stack. Never infer absence from a failed or partial read.
async function selectAdmissionStage(reader) {
  const { bucket, stage } = reader.desired.resources.state;
  const prefix = previewStagePrefix(stage);
  let items;
  try {
    items = await listObjects(
      reader.request,
      reader.accessToken,
      bucket,
      prefix,
      openAdmissionRows.length + 1,
    );
  } catch {
    return;
  }
  const ids = [];
  for (const item of items) {
    if (
      !hasStringFields(item, ["name", "generation"]) ||
      !generationPattern.test(item.generation) ||
      !item.name.startsWith(prefix) ||
      !item.name.endsWith(".json")
    ) {
      return;
    }
    ids.push(item.name.slice(prefix.length, -".json".length));
  }
  if (sameDistinctValues(ids, openAdmissionRows)) return "open";
  if (sameDistinctValues(ids, frontendWithdrawnRows)) return "frontend-withdrawn";
  if (sameDistinctValues(ids, apiClosedRows)) return "api-closed";
  return;
}

const allPublishingPresent = (snapshot) =>
  isDeepStrictEqual(
    snapshot?.plan?.remove?.map(({ topic }) => topic),
    previewQueueTopics,
  );

const pinnedFacts = ({ snapshot, admission, target, stage, scope }) => ({
  snapshot,
  admission,
  target,
  stage,
  approval: scope.approval,
  publication: scope.publication,
  installation: scope.installation,
});

const sameVerified = (first, second) =>
  !!first &&
  !!second &&
  isDeepStrictEqual(pinnedFacts(first), pinnedFacts(second));

async function verifyAdmission(context, snapshot) {
  if (!allPublishingPresent(snapshot)) return;
  const scope = await publishedScope(
    context,
    openAdmissionReadScope(context, snapshot),
    snapshot.build,
  );
  if (!scope || !(await scope.stillCurrent())) return;
  const drainUnused = () =>
    unusedClosureDrain({
      desired: scope.reader.desired,
      request: context.request,
      accessToken: context.receiptAccessToken,
    });
  if (!(await drainUnused())) return;
  const target = await retirementTarget(scope, snapshot.build);
  if (!target) return;
  const admission = await selectAdmissionStage(scope.reader);
  if (!admission) return;
  const stage = await readRetiringStage(scope, target, snapshot, admission, true);
  if (!stage || !isDeepStrictEqual(stage.publishing, previewQueueTopics)) return;
  if (!(await scope.verify(target.expected)) || !(await drainUnused())) return;
  return { snapshot, admission, target, stage, scope, drainUnused };
}

// A worker can still be serving queued callbacks after the API closes.
// Keep the original stage and installation through the last journal read.
async function confirmAdmission({ scope, target, snapshot, admission, stage, drainUnused }) {
  return await scope.verify(target.expected) && await drainUnused() &&
    isDeepStrictEqual(stage, await readRetiringStage(scope, target, snapshot, admission, true));
}

async function plan(input) {
  const context = admissionReviewInput(input);
  if (!context) return unverified();
  const beforeSnapshot = await sampleOpenAdmission(context);
  if (beforeSnapshot.state === "alert") return safeAlert(beforeSnapshot);
  if (beforeSnapshot.state === "wait") return safeWait(beforeSnapshot);
  if (
    beforeSnapshot.state !== "planned" ||
    !allPublishingPresent(beforeSnapshot)
  ) {
    return unverified();
  }
  const before = await verifyAdmission(context, beforeSnapshot);
  const middleSnapshot = await sampleOpenAdmission(context);
  if (!before || !isDeepStrictEqual(beforeSnapshot, middleSnapshot)) {
    return safeAlert(middleSnapshot);
  }
  const again = await verifyAdmission(context, middleSnapshot);
  const stable = sameVerified(before, again) && await confirmAdmission(again);
  const afterSnapshot = await sampleOpenAdmission(context);
  if (!stable || !isDeepStrictEqual(beforeSnapshot, afterSnapshot)) return safeAlert(afterSnapshot);
  const next = nextReviewByAdmission[again.admission];
  return next ? { state: next } : unverified();
}

// Advise only while every direct publishing grant is still in place.
export const planPreviewAdmission = (input) => plan(input).catch(unverified);
