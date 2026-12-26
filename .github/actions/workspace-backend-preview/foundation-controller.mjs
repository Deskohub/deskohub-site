// The normal rollout reader correctly refuses a partially-created stage.
// While Alchemy owns that stage, check the original authority and build
// independently at every mutation. Only a complete receipt can finish it.
import { firstWritePermissions } from "./first-write-permissions.mjs";
import { initialRecordCheckpoint } from "./initial-record-controller.mjs";
import { initialServiceCheckpoint } from "./initial-service-controller.mjs";
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds, previewFoundationSecrets,
  previewEnvironmentSecretId, previewFoundationLogicalIds, previewQueueLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readBuildRecord } from "./build-record.mjs";
import { withPreviewDatabaseConnection } from "./discover-neon.mjs";
import { writeInitialDatabaseVersion } from "./initial-database-version.mjs";
import { writeInitialSettingsVersion } from "./initial-settings-version.mjs";
import { readFoundationBeforeSettings, readPinnedPreviewFoundation, readPreviewFoundation } from "./foundation-inventory.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { hasExactKeys, isObject, refuse } from "./inventory-evidence.mjs";
import { observeManagedRegistry } from "./managed-registry.mjs";
import { observeProjectGrants } from "./project-grants.mjs";
import { inspectPreviewSandbox } from "./sandbox-setup.mjs";

// Closing a PR can retire both integrated providers. Keep all checks of
// the approved GCP assets even when the deployment is no longer reachable.
const verifyAssets = async ({ context, workflowId, sandbox }, expected, bindingCheck, owned) => {
  const { approval } = context;
  const { rollout } = expected;
  if (!isDeepStrictEqual(approval, expected.approval)) return false;
  const owns = async () => {
    const registry = await observeManagedRegistry(sandbox);
    if (registry.state !== "present" || !isDeepStrictEqual(registry.value, expected.repository)) return false;
    const record = await readBuildRecord({ ...sandbox, workflowId });
    if (owned) return isDeepStrictEqual(record, owned);
    return record?.claim === null && record.generation === rollout.build_generation;
  };
  if (!await owns()) return false;
  const [verified, image, setup, grants] = await Promise.all([
    bindingCheck(), observePreviewImage(sandbox),
    inspectPreviewSandbox({ accessToken: sandbox.accessToken, request: sandbox.request }),
    observeProjectGrants(sandbox),
  ]);
  return verified &&
    image.state === "present" && image.value.digest === rollout.image_digest &&
    setup.state === "verified" && grants === "absent" &&
    await owns() && await context.stillCurrent();
};

const verifyRollout = (input, expected, owned) => verifyAssets(input, expected, async () => {
  const { approval, rollout } = expected;
  const binding = await input.discover(input.context.desired);
  return !!binding && binding.deployment_origin === expected.deploymentOrigin &&
    binding.vercel_deployment_id === rollout.deployment_id &&
    binding.neon_project_id === approval.neon_project_id &&
    binding.neon_branch_id === rollout.database_branch_id &&
    binding.database_endpoint === expected.writerEndpoint;
}, owned);

export const verifyRolloutSources = (input, expected) => verifyRollout(input, expected);

// While building the incoming head, the outgoing service still has to
// match its historical digest. Only the exact new slot can replace idle.
export const verifyOutgoingAssets = (input, expected, build) => verifyRollout(input, expected, build);

// The closed controller must independently match the entire drain receipt.
export const verifyClosedAssets = (input, expected, matchesReceipt) =>
  verifyAssets(input, expected, matchesReceipt);

const matches = (desired, receipt, evidence) => {
  if (!evidence || evidence.accountPolicies["tasks-invoker"] !== receipt.invoker ||
      evidence.access !== receipt.access || evidence.settingsAccess !== receipt.settingsAccess) return false;
  const { project, region, queues } = desired.resources;
  const identities = {
    [previewFoundationSecrets.database.secret]: evidence.database.createTime,
    [previewFoundationSecrets.settings.secret]: evidence.settings.createTime,
  };
  for (const [role, logicalId] of Object.entries(previewAccountLogicalIds)) {
    identities[logicalId] = evidence.accounts[role].uniqueId;
  }
  for (const [topic, logicalId] of Object.entries(previewQueueLogicalIds)) {
    identities[logicalId] = `projects/${project}/locations/${region}/queues/${queues[topic]}`;
  }
  return isDeepStrictEqual(identities, receipt.identities);
};

export function foundationCheckpoint(input, expected, intact) {
  const current = async () => intact() && await verifyRolloutSources(input, expected) && intact();
  const permissions = firstWritePermissions(previewFoundationLogicalIds, current);
  // Finishing with empty secrets and initializing them are mutually
  // exclusive. Never reconstruct this capability from a serialized pin.
  const finish = async (result) => {
    if (!permissions.finish()) return;
    try {
      const receipt = structuredClone(result);
      if (!isObject(receipt) || !hasExactKeys(receipt, ["generations", "identities", "access", "settingsAccess", "invoker"])) return;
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
    beforeWrite: permissions.beforeWrite,
    async confirm(result) {
      return !!await finish(result);
    },
    async prepareFoundationSecrets(result) {
      const completed = await finish(result);
      if (!completed) return refuse("foundation-unconfirmed");
      return pinFoundationVersions(input, expected, completed)
        .catch(() => refuse("foundation-unconfirmed"));
    },
  });
}

// Only this continuation can initialize both containers. If a response is
// lost, the partial installation needs inspection before any further work.
// Alchemy receives neither the connection nor the application settings.
async function pinFoundationVersions({ context, approvalGeneration }, expected, completed) {
  const { writerEndpoint: databaseEndpoint } = expected;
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
  const settings = await writeInitialSettingsVersion({
    desired, accessToken, request,
    authorize: async () =>
      isDeepStrictEqual(foundation, await readFoundationBeforeSettings(reader, created)) && await unchanged(),
  });
  if (settings.state !== "created") {
    // Authorization rereads the entire foundation before the settings write.
    return refuse(settings.reason === "unauthorized" ? "foundation-unconfirmed" : "settings-unconfirmed");
  }
  const pinned = { ...foundation, settingsVersion: settings.value };
  const current = async () =>
    isDeepStrictEqual(pinned, await readPinnedPreviewFoundation(reader, created)) && await unchanged();
  if (!await current()) return refuse("foundation-unconfirmed");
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
    async beginRecord() {
      if (spent) return refuse("database-consumed");
      spent = true;
      if (!await current().catch(() => false)) return refuse("foundation-unconfirmed");
      return initialRecordCheckpoint({ ...completed, foundation: pinned, expected, created }, context.claim, approvalGeneration)
        .catch(() => refuse("deployment-binding-unverified"));
    },
    async beginServices() {
      if (spent) return refuse("database-consumed");
      spent = true;
      if (!await current().catch(() => false)) return refuse("foundation-unconfirmed");
      return initialServiceCheckpoint({ reader, foundation: pinned, unchanged, expected, created });
    },
    async recheck() {
      if (spent) return false;
      spent = true;
      return current().catch(() => false);
    },
  });
}
