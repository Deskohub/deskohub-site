// A quiet queue after closure is ambiguous. Work may have failed and
// expired after the integration removed its database. Bind the complete
// open-PR observation to its first stored generation before closing the PR.
import { isDeepStrictEqual } from "node:util";
import { copyClosureDispatch, sampleClosedDrain, sampleOpenDrain } from "./closure-controller.mjs";
import { confirmDrainReceipt, readConfirmedDrain, writeDrainReceipt } from "./drain-receipt.mjs";
import { evidenceDigest, unknown } from "./inventory-evidence.mjs";
import { closedDrainScope, retirementScope } from "./queue-retirement-controller.mjs";
import { closedDrainTarget, readRetirementStage, retirementTarget } from "./queue-retirement-inventory.mjs";
import { drainReceiptSchema } from "./drain-record.mjs";

const unverified = () => unknown("drain-unverified");
const alertOrUnknown = (sample) => sample?.state === "alert" ? sample : unverified();

const copyDrainDispatch = (input) => ({
  ...copyClosureDispatch(input),
  receiptAccessToken: input.receiptAccessToken,
  authorizeDrain: input.authorizeDrain,
});

const storage = (context, scope) => ({
  desired: scope.reader.desired, accessToken: context.receiptAccessToken, request: context.request,
});

// Neither the approval ledger generation nor another PR's approvals form
// part of this PR's durable identity. Compare the entire ledger within one
// run. Never include a connection, task, deployment URL or token.
const identityOf = ({ expected, created }, stage) => ({
  approval_digest: evidenceDigest(expected.approval),
  build_generation: expected.rollout.build_generation,
  evidence_digest: evidenceDigest({
    rollout: expected.rollout, repository: expected.repository, writer: expected.writerEndpoint, created, stage,
  }),
});

const receiptFor = (claim, identity) => ({
  schema: drainReceiptSchema,
  repository_id: claim.repository_id,
  pr_number: claim.pr_number,
  environment_id: claim.environment_id,
  head_sha: claim.head_sha,
  ...identity,
  workflow_id: claim.workflow_id,
  run_id: claim.run_id,
  run_attempt: claim.run_attempt,
  controller_sha: claim.workflow_sha,
  observed_at: new Date().toISOString(),
});

async function readyToRecord(context, snapshot, scope, target, stage) {
  const fresh = await sampleOpenDrain(context);
  if (!isDeepStrictEqual(fresh, snapshot)) return alertOrUnknown(fresh);
  const observed = await readRetirementStage(scope.reader, target, fresh, "api-closed", false);
  if (!isDeepStrictEqual(stage, observed) || !await scope.verify(target.expected)) return unverified();
  return { state: "quiet" };
}

// This is the only operation allowed to write the first receipt. Even a
// lost reply requires independent inspection: no upsert or recovery here.
export async function recordPreviewDrain(input) {
  try {
    const context = copyDrainDispatch(input);
    const snapshot = await sampleOpenDrain(context);
    if (snapshot.state !== "planned") return snapshot;
    const { authorizeDrain } = context;
    if (typeof authorizeDrain !== "function" || snapshot.plan.remove.length !== 0) return unverified();
    const scope = retirementScope(context, snapshot, "queue");
    if (!scope || !await scope.stillCurrent()) return unverified();
    const target = await retirementTarget(scope, snapshot.build);
    if (!target) return unverified();
    const stage = await readRetirementStage(scope.reader, target, snapshot, "api-closed", false);
    if (!stage || !await scope.verify(target.expected)) return unverified();
    const receipt = receiptFor(snapshot.claim, identityOf(target, stage));
    const verify = () => readyToRecord(context, snapshot, scope, target, stage);
    let status;
    const authorize = async () => {
      if (await authorizeDrain(scope.stopTarget) !== true) return false;
      status = await verify();
      return status.state === "quiet";
    };
    const source = storage(context, scope);
    const written = await writeDrainReceipt({ ...source, receipt, authorize });
    if (written.state !== "created") return alertOrUnknown(status);
    const confirmed = await confirmDrainReceipt(source, written.generation, receipt, async () => {
      status = await verify();
      return status.state === "quiet";
    });
    return confirmed ? { state: "drain-recorded" } : alertOrUnknown(status);
  } catch {
    return unverified();
  }
}

function precedesClosure(stored, snapshot) {
  // GitHub timestamps have second precision. The same second cannot
  // establish order. The provider clock must corroborate the observation.
  const closed = Date.parse(snapshot.closure.closed_at);
  return stored?.receipt.workflow_id === snapshot.claim.workflow_id &&
    stored.receipt.build_generation === snapshot.build.generation &&
    Date.parse(stored.confirmedAt) < closed && Date.parse(stored.confirmedAt) <= Date.now();
}

async function verifiedClosedSample(context, snapshot) {
  const scope = closedDrainScope(context, snapshot);
  if (!scope || !await scope.stillCurrent()) return;
  const source = storage(context, scope);
  const stored = await readConfirmedDrain(source);
  if (!precedesClosure(stored, snapshot) ||
      stored.receipt.approval_digest !== evidenceDigest(scope.approval)) return;
  const target = await closedDrainTarget(scope, snapshot.build);
  if (!target) return;
  const stage = await readRetirementStage(scope.reader, target, snapshot, "api-closed", false);
  if (!stage) return;
  const identity = identityOf(target, stage);
  if (identity.evidence_digest !== stored.receipt.evidence_digest) return;
  const stillStored = async () => isDeepStrictEqual(stored, await readConfirmedDrain(source));
  if (!await scope.verify(target.expected, stillStored)) return;
  return { stored, identity };
}

// Read-only. A verified drain does not imply integration cleanup or give
// the holder permission to run an Alchemy teardown.
export async function verifyClosedPreviewDrain(input) {
  try {
    const context = copyDrainDispatch(input);
    const before = await sampleClosedDrain(context);
    if (before.state !== "planned") return before;
    if (before.plan.remove.length !== 0) return unverified();
    const evidence = await verifiedClosedSample(context, before);
    const middle = await sampleClosedDrain(context);
    if (!evidence || !isDeepStrictEqual(before, middle)) return alertOrUnknown(middle);
    const again = await verifiedClosedSample(context, middle);
    const after = await sampleClosedDrain(context);
    if (!isDeepStrictEqual(evidence, again) || !isDeepStrictEqual(before, after)) return alertOrUnknown(after);
    const { merged, database } = after.closure;
    return { state: "verified", merged, database };
  } catch {
    return unverified();
  }
}
