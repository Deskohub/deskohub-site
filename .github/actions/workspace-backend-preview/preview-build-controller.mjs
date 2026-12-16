// The protected workflow owns these dependencies. Only the upload identifiers
// cross back from the isolated runner. No workflow instantiates this yet.
import { isDeepStrictEqual } from "node:util";
import { readPreviewApprovals } from "./approval-record.mjs";
import { prepareBuildHandoff } from "./build-inputs.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { previousRollout } from "./previous-rollout.mjs";
import { claimPreviewBuild, inspectServingRollout, planPreviewBuildRollout, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import { accessTokenPattern, refuse } from "./inventory-evidence.mjs";
import { observeInitialProvision } from "./initial-provision.mjs";
import { publishUploadedImage } from "./upload-publication.mjs";

// Bind one dispatch. Keep the receipt on trusted main across jobs. Each gate
// rechecks the live PR, named reviewer, approval record and coordinator row.
export function createPreviewBuildController({
  env, requested, credentials, workflowId, request, readPr, sandboxAccessToken,
  approvalAccessToken, connectCoordinator, crane, neonProjectId,
} = {}) {
  const readLease = createLeaseReader(connectCoordinator);
  if (!readLease || typeof readPr !== "function" ||
      typeof request !== "function" || typeof approvalAccessToken !== "string" ||
      !accessTokenPattern.test(approvalAccessToken)) return undefined;

  const context = {
    ...structuredClone({ env, requested, credentials }),
    workflowId, request, readPr, sandboxAccessToken,
    readLease,
    readApprovals: () => readPreviewApprovals({ accessToken: approvalAccessToken, request }),
  };
  // Only a plan issued by this controller can be compared. Keep the original
  // private so changing the caller's copy cannot change the comparison.
  const snapshots = new WeakMap();
  const probes = new WeakMap();
  const observeRollout = () => planPreviewBuildRollout(context, neonProjectId)
    .catch(() => refuse("rollout-unverified"));
  const compareRollout = async (expected) => {
    const current = await observeRollout();
    if (current.state !== "planned") return current;
    return isDeepStrictEqual(current, expected) ? current : refuse("rollout-changed");
  };
  // All uses consume the same one-shot comparison. Keep the approved branch
  // and deployment origin private until a fresh reuse check agrees.
  const recheck = async (key, store = snapshots) => {
    const expected = store.get(key);
    if (!expected) return refuse("rollout-unverified");
    store.delete(key);
    return compareRollout(expected);
  };
  return {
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
      const result = await observeInitialProvision(current.rollout, context)
        .catch(() => refuse("preview-not-verified-empty"));
      if (result.state !== "empty") return result;
      // The scans can outlive a lease, head, approval or build generation.
      const final = await compareRollout(current);
      return final.state === "planned" ? result : final;
    },
    async inspectUpdate(plan) {
      const current = await recheck(plan);
      if (current.state !== "planned") return current;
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
      return final.state === "planned" ? { state: "consistent" } : final;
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
