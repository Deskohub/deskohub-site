// The normal rollout reader correctly refuses a partially-created stage.
// While Alchemy owns that stage, check the original authority and build
// independently at every mutation. Only a complete receipt can finish it.
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds, previewDatabaseSecretLogicalIds,
  previewFoundationLogicalIds, previewQueueLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readBuildRecord } from "./build-record.mjs";
import { readPreviewFoundation } from "./foundation-inventory.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { observeManagedRegistry } from "./managed-registry.mjs";
import { observeProjectGrants } from "./project-grants.mjs";
import { inspectPreviewSandbox } from "./sandbox-setup.mjs";

const unchanged = async ({ context, workflowId, sandbox, discover }, expected) => {
  const { desired, approval } = context;
  const { rollout } = expected;
  if (!isDeepStrictEqual(approval, expected.approval)) return false;
  const owns = async () => {
    const registry = await observeManagedRegistry(sandbox);
    if (registry.state !== "present" || !isDeepStrictEqual(registry.value, expected.repository)) return false;
    const record = await readBuildRecord({ ...sandbox, workflowId });
    return record?.claim === null && record.generation === rollout.build_generation;
  };
  if (!await owns()) return false;
  const [binding, image, setup, grants] = await Promise.all([
    discover(desired), observePreviewImage(sandbox),
    inspectPreviewSandbox({ accessToken: sandbox.accessToken, request: sandbox.request }),
    observeProjectGrants(sandbox),
  ]);
  return binding?.deployment_origin === expected.deploymentOrigin &&
    binding.vercel_deployment_id === rollout.deployment_id &&
    binding.neon_project_id === approval.neon_project_id &&
    binding.neon_branch_id === rollout.database_branch_id &&
    binding.database_endpoint === expected.writerEndpoint &&
    image.state === "present" && image.value.digest === rollout.image_digest &&
    setup.state === "verified" && grants === "absent" &&
    await owns() && await context.stillCurrent();
};

const matches = (desired, receipt, evidence) => {
  if (!evidence || evidence.accountPolicies["tasks-invoker"] !== receipt.invoker ||
      evidence.access !== receipt.access) return false;
  const { project, region, queues } = desired.resources;
  const identities = { [previewDatabaseSecretLogicalIds.secret]: evidence.database.createTime };
  for (const [role, logicalId] of Object.entries(previewAccountLogicalIds)) {
    identities[logicalId] = evidence.accounts[role].uniqueId;
  }
  for (const [topic, logicalId] of Object.entries(previewQueueLogicalIds)) {
    identities[logicalId] = `projects/${project}/locations/${region}/queues/${queues[topic]}`;
  }
  return isDeepStrictEqual(identities, receipt.identities);
};

export function foundationCheckpoint(input, expected, intact) {
  const remaining = new Set(previewFoundationLogicalIds);
  let inFlight = 0;
  let closed = false;
  const current = async () => intact() && await unchanged(input, expected) && intact();
  // Alchemy schedules independent creates concurrently. Only callers
  // already waiting before the first read can use the same observation.
  // Never reuse a started check or cache a successful authorization.
  let waiting;
  const beforeMutation = () => {
    waiting ??= setImmediate().then(() => {
      waiting = undefined;
      return !closed && current();
    });
    return waiting;
  };
  return Object.freeze({
    state: "prepared",
    async beforeWrite(logicalId) {
      // Consume each permission before any await. A failed or duplicate
      // request invalidates concurrent authorizations as well.
      if (closed || !remaining.delete(logicalId)) {
        closed = true;
        return false;
      }
      inFlight++;
      try {
        if (!await beforeMutation()) closed = true;
      } catch {
        closed = true;
      } finally {
        inFlight--;
      }
      return !closed;
    },
    async confirm(result) {
      if (closed) return false;
      closed = true;
      try {
        if (remaining.size !== 0 || inFlight !== 0) return false;
        const receipt = structuredClone(result);
        if (!isObject(receipt) || !hasExactKeys(receipt, ["generations", "identities", "access", "invoker"])) return false;
        const inspect = () => readPreviewFoundation({ ...input.sandbox, receipt: receipt.generations });
        const before = await inspect();
        if (!matches(input.sandbox.desired, receipt, before) || !await current()) return false;
        return isDeepStrictEqual(before, await inspect()) && await current() && isDeepStrictEqual(result, receipt);
      } catch {
        return false;
      }
    },
  });
}
