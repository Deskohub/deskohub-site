// After API admission closes, identify a single review on the still-open PR.
// Only the separate protected operations may retire a grant or record a drain.
import { isDeepStrictEqual } from "node:util";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { sampleOpenDrain } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { publishedScope } from "../../../../.github/actions/workspace-backend-preview/completed-rollout.mjs";
import { drainIdentity, drainStorage } from "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs";
import { readConfirmedDrain, unusedClosureDrain } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.mjs";
import { strandedWorkAlert } from "../../../../.github/actions/workspace-backend-preview/drain-review-outcomes.mjs";
import { evidenceDigest, refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { copyOpenDrainReaders, trustedReviewRun } from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import { previewDeploymentBindingReader } from "../../../../.github/actions/workspace-backend-preview/provider-discovery.mjs";
import { retirementScope } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-controller.mjs";
import { retirementTarget } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { readRetiringStage } from "../../../../.github/actions/workspace-backend-preview/retiring-stage.mjs";

function alertOrRefuse(sample, reason = "drain-plan-unverified") {
  return strandedWorkAlert(sample) ?? refuse(reason);
}

function canonicalPublishing(sample, stage) {
  if (
    !Array.isArray(sample.plan?.remove) ||
    stage.admission !== "api-closed" ||
    stage.serving !== false ||
    !Array.isArray(stage.publishing)
  ) {
    return undefined;
  }
  const planned = sample.plan.remove.map((item) => item?.topic);
  if (!isDeepStrictEqual(stage.publishing, planned)) return undefined;
  const canonical = previewQueueTopics.filter((topic) =>
    stage.publishing.includes(topic)
  );
  if (!isDeepStrictEqual(stage.publishing, canonical)) return undefined;
  for (const topic of previewQueueTopics) {
    const entry = sample.queues?.[topic];
    if (
      entry?.state !== "present" ||
      entry.value?.pending !== false ||
      entry.value?.enqueuers !== (canonical.includes(topic) ? "present" : "absent")
    ) {
      return undefined;
    }
  }
  return canonical;
}

function matchesRecordedDrain(stored, sample, scope, identity) {
  if (!stored) return false;
  const { receipt, confirmedAt } = stored;
  const confirmedMs = Date.parse(confirmedAt);
  const observedMs = Date.parse(receipt.observed_at);
  const now = Date.now();
  if (
    !Number.isFinite(confirmedMs) ||
    !Number.isFinite(observedMs) ||
    observedMs > confirmedMs ||
    confirmedMs > now
  ) {
    return false;
  }
  if (scope.publication) {
    const publishedMs = Date.parse(scope.publication.createdAt);
    if (!Number.isFinite(publishedMs) || publishedMs > observedMs) return false;
  }
  const { claim, build } = sample;
  return (
    receipt.repository_id === claim.repository_id &&
    receipt.pr_number === claim.pr_number &&
    receipt.environment_id === claim.environment_id &&
    receipt.head_sha === claim.head_sha &&
    receipt.workflow_id === claim.workflow_id &&
    receipt.build_generation === build.generation &&
    receipt.build_generation === identity.build_generation &&
    receipt.approval_digest === identity.approval_digest &&
    receipt.approval_digest === evidenceDigest(scope.approval) &&
    receipt.evidence_digest === identity.evidence_digest
  );
}

async function verifyOnce(snapshot, sample) {
  try {
    const scope = await publishedScope(
      snapshot,
      retirementScope(snapshot, sample, "queue"),
      sample.build
    );
    if (!scope || !(await scope.stillCurrent())) return undefined;
    const target = await retirementTarget(scope, sample.build);
    if (!target) return undefined;
    const stage = await readRetiringStage(
      scope,
      target,
      sample,
      "api-closed",
      false
    );
    if (!stage) return undefined;
    const publishing = canonicalPublishing(sample, stage);
    if (!publishing) return undefined;
    const source = drainStorage(snapshot, scope);
    const identity = drainIdentity(target, stage);
    let drain;
    if (await unusedClosureDrain(source)) {
      drain = publishing.length
        ? { kind: "retire-queue-grant", topic: publishing[0] }
        : { kind: "record-drain" };
    } else {
      if (publishing.length) return;
      const stored = await readConfirmedDrain(source);
      if (!matchesRecordedDrain(stored, sample, scope, identity)) {
        return undefined;
      }
      drain = { kind: "drain-recorded", stored };
    }
    if (!(await scope.verify(target.expected))) return undefined;
    return { scope, target, stage, drain, sample };
  } catch {
    return undefined;
  }
}

function observation({ sample, target, stage, drain, scope }) {
  const { approval, publication, installation, stopTarget } = scope;
  return { sample, target, stage, drain, approval, publication, installation, stopTarget };
}

async function confirmDrain(snapshot, { scope, target, stage, sample, drain }) {
  try {
    if (!await scope.verify(target.expected)) return false;
    const source = drainStorage(snapshot, scope);
    const matches = drain.kind === "drain-recorded"
      ? isDeepStrictEqual(drain.stored, await readConfirmedDrain(source))
      : await unusedClosureDrain(source);
    return matches && isDeepStrictEqual(
      stage, await readRetiringStage(scope, target, sample, "api-closed", false)
    );
  } catch {
    return false;
  }
}

async function inspect(snapshot) {
  // Keep the drain journal reader and publisher check out of the queue sampler.
  const {
    receiptAccessToken: _receipt,
    verifyPublishersStopped: _check,
    ...sampleContext
  } = snapshot;

  const before = await sampleOpenDrain(sampleContext);
  if (before.state === "wait" && before.database === "present" &&
      (before.reason === "build-owned" || before.reason === "queue-draining")) {
    return { state: "wait", reason: before.reason };
  }
  if (before.state !== "planned") return alertOrRefuse(before);

  const first = await verifyOnce(snapshot, before);
  const middle = await sampleOpenDrain(sampleContext);
  if (!first || !isDeepStrictEqual(before, middle)) {
    return alertOrRefuse(middle, first ? "plan-stale" : "drain-plan-unverified");
  }

  const second = await verifyOnce(snapshot, middle);
  // The publisher check may wait for an operator. Confirm that the workers
  // still have their original configuration and grants when it returns.
  const stable = second && isDeepStrictEqual(observation(first), observation(second)) &&
    await confirmDrain(snapshot, second);
  const after = await sampleOpenDrain(sampleContext);
  if (!stable || !isDeepStrictEqual(before, after)) return alertOrRefuse(after, "plan-stale");

  const { kind: state, topic } = second.drain;
  return state === "retire-queue-grant" ? { state, topic } : { state };
}

export async function planPreviewDrain(input) {
  try {
    const snapshot = copyOpenDrainReaders(input);
    if (!snapshot) return refuse("controller-unconfigured");
    if (snapshot.env.WORKSPACE_PREVIEW_MODE !== "on-demand") return refuse("mode-off");
    if (!trustedReviewRun(snapshot.env) || !previewDeploymentBindingReader(snapshot)) {
      return refuse("controller-unverified");
    }
    return await inspect(snapshot);
  } catch {
    return refuse("drain-plan-unverified");
  }
}
