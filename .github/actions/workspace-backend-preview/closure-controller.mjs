// Protected, read-only dispatch. The approval record supplies the branch.
// A lease sample cannot stop publishers or authorize resource removal.
import { isDeepStrictEqual } from "node:util";
import { requireTrustedContext } from "../workspace-e2e-flows/preview-request.mjs";
import { readPreviewApprovalRecord } from "./approval-record.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { verifyPreviewRun } from "./build-authority.mjs";
import { decimalPattern } from "./build-record.mjs";
import { observePreviewClosure, observePreviewDrain, observeQueueGrantSnapshot } from "./closure-inventory.mjs";
import { resolveClosureTarget } from "./closure-target.mjs";
import { accessTokenPattern, isString, unknown } from "./inventory-evidence.mjs";
import { projectIdPattern, repository } from "./target.mjs";

function copyDispatch(options) {
  try {
    const { env, credentials, request, connectCoordinator, workflowId, neonProjectId,
      approvalAccessToken, sandboxAccessToken } = options;
    return { ...structuredClone({ env, credentials }), request, connectCoordinator,
      workflowId, neonProjectId, approvalAccessToken, sandboxAccessToken };
  } catch {
    return undefined;
  }
}

async function inspect(context, observe) {
  if (!context) return unknown("controller-unverified");
  try {
    const { env, credentials, request, connectCoordinator, workflowId, neonProjectId,
      approvalAccessToken, sandboxAccessToken } = context;
    const { GH_TOKEN: githubToken, NEON_API_KEY: neonAccessToken } = credentials;
    requireTrustedContext(env);
    const readLease = createLeaseReader(connectCoordinator);
    if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_RUN_ATTEMPT !== "1" ||
        !isString(env.PR_NUMBER) || !isString(env.HEAD_SHA) ||
        ![env.GITHUB_RUN_ID, workflowId].every((id) => isString(id) && decimalPattern.test(id)) ||
        !isString(neonProjectId) || !projectIdPattern.test(neonProjectId) ||
        typeof request !== "function" || !readLease ||
        ![githubToken, neonAccessToken, approvalAccessToken, sandboxAccessToken].every(
          (token) => isString(token) && accessTokenPattern.test(token)
        )) return unknown("controller-unconfigured");

    const record = await readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
    const desired = resolveClosureTarget({
      record, prNumber: env.PR_NUMBER, headSha: env.HEAD_SHA, neonProjectId,
    });
    if (!desired) return unknown("approval-unverified");

    const verify = () => verifyPreviewRun({
      env, desired, workflowId, githubToken, request,
      readLease,
    });
    const claim = await verify();
    if (!claim) return unknown("controller-unverified");
    const result = await observe({
      desired, expectedRecord: record, workflowId, githubToken, request,
      approvalAccessToken, sandboxAccessToken, neonProjectId, neonAccessToken,
      vercelCredentials: credentials,
    });
    const current = await verify();
    // Never silence an incident because the run lost its lease during the scan.
    if (result.state === "alert") return result;
    if (!isDeepStrictEqual(current, claim)) return unknown("controller-changed");
    return result.state === "planned" ? { ...result, claim } : result;
  } catch {
    return unknown("controller-unverified");
  }
}

// The caller cannot switch the PR state check through dispatch options.
export const inspectClosedPreview = (options) => inspect(copyDispatch(options), observePreviewClosure);
export const inspectPreviewDrain = (options) => inspect(copyDispatch(options), observePreviewDrain);
export async function planQueueGrantRemoval(options) {
  const snapshot = await inspect(copyDispatch(options), observeQueueGrantSnapshot);
  return snapshot.state === "planned" ? snapshot.plan : snapshot;
}

// One protected dispatch. A recheck identifies only the first remaining
// queue. It neither fences publishers nor performs a policy change.
export function createQueueGrantController(options) {
  const context = copyDispatch(options);
  if (!context) return undefined;
  const snapshots = new WeakMap();
  const verifiedTargets = new WeakMap();
  const observe = () => inspect(context, observeQueueGrantSnapshot);
  const consume = async (store, key, reason) => {
    const before = store.get(key);
    if (!before) return unknown(reason);
    // Consume before yielding so concurrent calls cannot reuse the same proof.
    store.delete(key);
    const after = await observe();
    return after.state === "planned" ? { state: "planned", before, after } : after;
  };
  return {
    async planQueueGrantRemoval() {
      const current = await observe();
      if (current.state !== "planned") return current;
      const plan = structuredClone(current.plan);
      snapshots.set(plan, current);
      return plan;
    },
    async recheckQueueGrantRemoval(plan) {
      const result = await consume(snapshots, plan, "grant-plan-unverified");
      if (result.state !== "planned") return result;
      const { before: expected, after: current } = result;
      if (!isDeepStrictEqual(current, expected)) return unknown("grant-plan-changed");
      const [target] = current.plan.remove;
      if (!target) return { state: "empty" };
      const verified = { state: "verified", target: structuredClone(target) };
      verifiedTargets.set(verified, current);
      return verified;
    },
    async verifyQueueGrantRemoval(verified) {
      const result = await consume(verifiedTargets, verified, "grant-target-unverified");
      if (result.state !== "planned") return result;
      const { before, after } = result;
      if (isDeepStrictEqual(before, after)) return { state: "wait", reason: "enqueue-grants-remain" };
      return onlyTargetCleared(before, after)
        ? { state: "observed", enqueuers: "absent", topic: before.plan.remove[0].topic }
        : unknown("grant-plan-changed");
    },
  };
}

// A fresh grant sample requires missing member rows for every empty policy.
// Permit only that policy transition, retaining the queue's own generation.
function onlyTargetCleared(before, after) {
  const expected = structuredClone(before);
  const target = expected.plan.remove.shift();
  const next = after.queues[target.topic];
  if (next.state !== "present" || next.value.policy_etag === target.policy_etag) return false;
  const queue = expected.queues[target.topic].value;
  queue.enqueuers = "absent";
  queue.policy_etag = next.value.policy_etag;
  return isDeepStrictEqual(expected, after);
}
