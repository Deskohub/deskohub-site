// The protected workflow owns these dependencies. Only the upload identifiers
// cross back from the isolated runner. No workflow instantiates this yet.
import { isDeepStrictEqual } from "node:util";
import { readPreviewApprovalRecord } from "./approval-record.mjs";
import { prepareBuildHandoff } from "./build-inputs.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { previousRollout } from "./previous-rollout.mjs";
import { beginFoundation, claimPreviewBuild, initializePreviewBuild, inspectInitialPreviewBuild, inspectServingRollout, planPreviewBuildRollout, prepareRegistryCreation, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import { accessTokenPattern, refuse } from "./inventory-evidence.mjs";
import { observeInitialProvision } from "./initial-provision.mjs";
import { publishUploadedImage } from "./upload-publication.mjs";

// Bind one dispatch. Keep the receipt on trusted main across jobs. Each gate
// rechecks the live PR, named reviewer, approval record and coordinator row.
export function createPreviewBuildController({
  env, requested, credentials, workflowId, request, readPr, sandboxAccessToken,
  approvalAccessToken, deploymentRequestToken, receiptAccessToken,
  approvalWriterToken, changeAccessToken, progressAccessToken,
  connectCoordinator, crane, neonProjectId,
} = {}) {
  const readLease = createLeaseReader(connectCoordinator);
  if (!readLease || typeof readPr !== "function" ||
      typeof request !== "function" || typeof approvalAccessToken !== "string" ||
      !accessTokenPattern.test(approvalAccessToken)) return undefined;

  const readApprovalRecord = () => readPreviewApprovalRecord({ accessToken: approvalAccessToken, request });
  const context = {
    ...structuredClone({ env, requested, credentials }),
    workflowId, request, readPr, sandboxAccessToken, approvalAccessToken,
    deploymentRequestToken, receiptAccessToken,
    approvalWriterToken, changeAccessToken, progressAccessToken,
    readLease,
    readApprovals: async () => (await readApprovalRecord())?.approvals,
  };
  // Only a plan issued by this controller can be compared. Keep the original
  // private so changing the caller's copy cannot change the comparison.
  const snapshots = new WeakMap();
  const probes = new WeakMap();
  const provisions = new WeakMap();
  const observeRollout = () => planPreviewBuildRollout(context, neonProjectId)
    .catch(() => refuse("rollout-unverified"));
  const withoutCheck = ({ sameDeployment: _, ...snapshot }) => snapshot;
  const compareRollout = async (expected) => {
    const current = await observeRollout();
    if (current.state === "repository-required") return refuse("rollout-changed");
    if (current.state !== "planned") return current;
    if (!isDeepStrictEqual(withoutCheck(current), withoutCheck(expected)) ||
        typeof expected.sameDeployment !== "function" ||
        !await expected.sameDeployment()) return refuse("rollout-changed");
    return { ...current, sameDeployment: expected.sameDeployment };
  };
  // Every proof is used once. Take it before any await so a concurrent or
  // later call with the same object finds nothing.
  const take = (key, store) => {
    const expected = store.get(key);
    store.delete(key);
    return expected;
  };
  // All uses consume the same one-shot comparison. Keep the approved branch
  // and deployment origin private until a fresh reuse check agrees.
  const recheck = async (key, store = snapshots) => {
    const expected = take(key, store);
    if (!expected) return refuse("rollout-unverified");
    return compareRollout(expected);
  };
  // First rollout: the whole stage is empty between two agreeing rollout
  // observations. The scans can outlive a lease, head, approval or build.
  const verifyEmpty = async (current) => {
    const result = await observeInitialProvision(current.rollout, context)
      .catch(() => refuse("preview-not-verified-empty"));
    if (result.state !== "empty") return result;
    const final = await compareRollout(current);
    return final.state === "planned" ? { state: "verified", evidence: result } : final;
  };
  // Update: the previous head's image and settled identities read twice,
  // with a full rollout comparison between and after the reads.
  const verifyServing = async (current) => {
    const prior = previousRollout({ ...current, desired: context.requested.environment });
    if (!prior) return refuse("previous-rollout-unverified");
    const inspect = () => inspectServingRollout(context, current.services, prior)
      .catch(() => refuse("previous-rollout-unverified"));
    const before = await inspect();
    if (before.state === "refused") return before;
    const middle = await compareRollout(current);
    if (middle.state !== "planned") return middle;
    const after = await inspect();
    if (after.state === "refused") return after;
    if (!isDeepStrictEqual(before, after)) return refuse("rollout-changed");
    const final = await compareRollout(current);
    return final.state === "planned" ? { state: "verified", evidence: { prior, serving: before } } : final;
  };
  // Branch only on the controller's own rollout. A partial plan reaches the
  // check that refuses it; a refusal never falls back to the other check.
  const provisionCheck = (rollout) => {
    if (rollout.action !== "provision") return undefined;
    return rollout.services.every(({ change }) => change === "create")
      ? { action: "create", verify: verifyEmpty }
      : { action: "update", verify: verifyServing };
  };
  const unchangedProof = (prepared, copy) => {
    try {
      return isDeepStrictEqual(prepared, copy);
    } catch {
      return false;
    }
  };
  const verifyProvision = async (prepared, expected) => {
    if (!expected || !unchangedProof(prepared, expected.copy)) return refuse("rollout-unverified");
    const current = await compareRollout(expected.current);
    if (current.state !== "planned") return current;
    const result = await expected.verify(current);
    if (result.state !== "verified") return result;
    if (!isDeepStrictEqual(result.evidence, expected.evidence)) return refuse("rollout-changed");
    return unchangedProof(prepared, expected.copy) ? { state: "unchanged" } : refuse("rollout-unverified");
  };
  return {
    inspectInitialBuild: (confirmRequest) => {
      let ledger;
      const pinned = {
        ...context,
        readApprovals: async () => {
          const current = await readApprovalRecord();
          if (!current) return undefined;
          if (!ledger) ledger = current;
          else if (!isDeepStrictEqual(ledger, current)) return undefined;
          return current.approvals;
        },
      };
      return inspectInitialPreviewBuild(pinned, neonProjectId, confirmRequest)
        .catch(() => refuse("initial-build-unverified"));
    },
    initializeBuild: () => initializePreviewBuild(context, neonProjectId)
      .catch(() => refuse("initial-build-unconfirmed")),
    prepareRegistry: () => prepareRegistryCreation(context, neonProjectId)
      .catch(() => refuse("registry-unverified")),
    async planRollout() {
      const current = await observeRollout();
      if (current.state !== "planned") return current;
      const plan = structuredClone(current.rollout);
      snapshots.set(plan, current);
      return plan;
    },
    async recheckRollout(plan) {
      const current = await recheck(plan);
      return current.state === "planned" ? current.rollout : current;
    },
    async inspectInitialProvision(plan) {
      const current = await recheck(plan);
      if (current.state !== "planned") return current;
      const result = await verifyEmpty(current);
      return result.state === "verified" ? { state: "empty" } : result;
    },
    async inspectUpdate(plan) {
      const current = await recheck(plan);
      if (current.state !== "planned") return current;
      const result = await verifyServing(current);
      return result.state === "verified" ? { state: "consistent" } : result;
    },
    // Read-only declaration pass before a provider apply. The result copies
    // protected data only; every observation it rests on stays private.
    async prepareProvision(plan) {
      const expected = take(plan, snapshots);
      if (!expected) return refuse("rollout-unverified");
      const check = provisionCheck(expected.rollout);
      if (!check) return refuse("provision-not-required");
      const current = await compareRollout(expected);
      if (current.state !== "planned") return current;
      const result = await check.verify(current);
      if (result.state !== "verified") return result;
      const { rollout, approval, writerEndpoint } = current;
      const prepared = structuredClone({
        state: "prepared", action: check.action, approval, rollout, writerEndpoint,
        callback: { originDigest: current.callbackOriginDigest },
        ...(check.action === "update" && { servingDatabase: result.evidence.prior.servingDatabase }),
      });
      provisions.set(prepared, {
        current, verify: check.verify, evidence: result.evidence, copy: structuredClone(prepared),
      });
      return prepared;
    },
    // Repeats the whole declaration pass. Any changed observation, or any
    // change to the returned object, even while the reads run, refuses.
    recheckProvision(prepared) {
      return verifyProvision(prepared, take(prepared, provisions));
    },
    // The creation path consumes the same protected proof as a dry recheck.
    // The two branches cannot each act on one preparation.
    async beginFoundation(prepared) {
      const expected = take(prepared, provisions);
      if (expected?.copy.action !== "create") return refuse("initial-provision-required");
      // Pin the approval generation before this dispatch's first write.
      // No replacement, including an identical row, can resume this run.
      const ledger = await readApprovalRecord();
      if (!ledger) return refuse("approval-unverified");
      const verified = await verifyProvision(prepared, expected);
      if (verified.state !== "unchanged") return verified;
      const pinned = {
        ...context,
        approvalGeneration: ledger.generation,
        readApprovals: async () => {
          const check = await readApprovalRecord();
          if (isDeepStrictEqual(ledger, check)) return check.approvals;
        },
      };
      return beginFoundation(pinned, neonProjectId, expected.current, () => unchangedProof(prepared, expected.copy))
        .catch(() => refuse("rollout-unverified"));
    },
    async prepareProbe(plan) {
      const current = await recheck(plan);
      if (current.state !== "planned") return current;
      if (current.rollout.action !== "reuse") return refuse("rollout-required");
      const { rollout, approval, deploymentOrigin, servingDatabase } = current;
      const prepared = structuredClone({ state: "prepared", rollout, approval, deploymentOrigin, servingDatabase });
      probes.set(prepared, current);
      return prepared;
    },
    // A provider or the lease can change while the frontend contacts the API.
    // This checks the private rollout again, never the truth of a probe reply.
    async recheckProbe(prepared) {
      const current = await recheck(prepared, probes);
      return current.state === "planned" ? { state: "unchanged" } : current;
    },
    claim: () => claimPreviewBuild(context),
    async beforeBuild(receipt) {
      const checkpoint = await verifyPreviewBuildCheckpoint({ ...context, phase: "build", receipt });
      if (checkpoint.state !== "verified") return checkpoint;
      const output = prepareBuildHandoff(checkpoint.inputs);
      return output
        ? { state: "verified", phase: "build", output }
        : refuse("build-inputs-invalid");
    },
    publish: (receipt, upload) => publishUploadedImage({ ...context, receipt, upload, crane }),
  };
}
