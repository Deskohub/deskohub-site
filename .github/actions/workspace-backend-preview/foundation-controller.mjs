// The normal rollout reader correctly refuses a partially-created stage.
// While Alchemy owns that stage, check the original authority and build
// independently at every mutation. Only a complete receipt can finish it.
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds, previewDatabaseSecretLogicalIds,
  previewEnvironmentSecretId, previewFoundationLogicalIds, previewQueueLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readBuildRecord } from "./build-record.mjs";
import { withPreviewDatabaseConnection } from "./discover-neon.mjs";
import { writeInitialDatabaseVersion } from "./initial-database-version.mjs";
import { readPinnedPreviewFoundation, readPreviewFoundation } from "./foundation-inventory.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { hasExactKeys, isObject, refuse } from "./inventory-evidence.mjs";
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
  // Finishing with an empty secret and initializing it are mutually
  // exclusive. Never reconstruct this capability from a serialized pin.
  const finish = async (result) => {
    if (closed) return;
    closed = true;
    try {
      if (remaining.size !== 0 || inFlight !== 0) return;
      const receipt = structuredClone(result);
      if (!isObject(receipt) || !hasExactKeys(receipt, ["generations", "identities", "access", "invoker"])) return;
      const reader = { ...input.sandbox, receipt: receipt.generations };
      const unchanged = async () => await current() && isDeepStrictEqual(result, receipt);
      const foundation = await readPreviewFoundation(reader);
      if (!matches(input.sandbox.desired, receipt, foundation) || !await unchanged()) return;
      if (!isDeepStrictEqual(foundation, await readPreviewFoundation(reader)) || !await unchanged()) return;
      return { reader, foundation, unchanged };
    } catch {
      return;
    }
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
      return !!await finish(result);
    },
    async prepareDatabase(result) {
      const completed = await finish(result);
      if (!completed) return refuse("foundation-unconfirmed");
      return pinDatabase(input.context, expected.writerEndpoint, completed)
        .catch(() => refuse("database-unconfirmed"));
    },
  });
}

// Only this protected, in-process continuation can take the PR from an empty
// secret to its first version. Neither the connection nor its encoding goes
// to Alchemy. A lost operation must be inspected, never retried here.
async function pinDatabase(context, databaseEndpoint, completed) {
  const { reader, foundation, unchanged } = completed;
  const { desired, accessToken, request } = reader;
  const { approval, credentials } = context;
  const { neon_project_id: projectId, neon_branch_id: branchId } = approval;
  let created;
  const accepted = await withPreviewDatabaseConnection({
    desired, projectId, branchId, databaseEndpoint, accessToken: credentials.NEON_API_KEY, request,
  }, async (bytes) => {
    const result = await writeInitialDatabaseVersion({
      desired, accessToken, request, databaseEndpoint, bytes,
      authorize: async () => isDeepStrictEqual(foundation, await readPreviewFoundation(reader)) && await unchanged(),
    });
    if (result.state !== "created") return false;
    created = result.value;
    return true;
  });
  if (!accepted || !created) return refuse("database-unconfirmed");
  const current = async () =>
    isDeepStrictEqual(foundation, await readPinnedPreviewFoundation(reader, created)) && await unchanged();
  if (!await current()) return refuse("database-unconfirmed");
  let spent = false;
  return Object.freeze({
    state: "pinned",
    database: Object.freeze({
      secretId: previewEnvironmentSecretId(desired.environment_id, "database"),
      endpoint: databaseEndpoint,
      version: created.version,
      neonProjectId: projectId,
      neonBranchId: branchId,
    }),
    async recheck() {
      if (spent) return false;
      spent = true;
      return current().catch(() => false);
    },
  });
}
