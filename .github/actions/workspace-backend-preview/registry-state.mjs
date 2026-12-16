// Read-only Alchemy state of one PR's preview image repository.
//
// The repository has its own pre-build stack, `previewRegistryStack`, in the
// same state bucket as the per-PR services stack and under the same stage,
// the PR's environment ID, so its rows sit in a separate folder:
// `${previewRegistryStack}/${environmentId}/`. That folder may hold only the
// repository's top-level row and the stage's deploy lease; anything else,
// such as stack outputs, another resource or a nested key, reads as doubt.
//
// `observePreviewRegistryState` answers:
// - `absent`: two complete listings of the folder both show no object.
// - `present`: the folder holds exactly the repository row, optionally with a
//   lapsed and unmigrated lease, and the row is settled, never adopted, has
//   the shared props and attributes that name the PR's canonical repository
//   as the installed provider records it. The value carries the row's state
//   generation and the repository's recorded creation time.
// - `unknown` with a fixed reason: anything else.
//
// The whole folder is listed before and after the reads, and every object
// is read at the generation the first listing named, so a deploy that moved
// the state meanwhile reads as doubt. Nothing is written. Redirects are
// refused, and no provider message, name or payload leaves this module.
import { isDeepStrictEqual } from "node:util";
import {
  previewImageRegistry,
  previewRegistryLogicalId,
  previewRegistryProps,
  previewRegistryStack,
  previewSandboxProject as project,
  previewSandboxRegion as region,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { Unknown, absent, fail, isObject, isString, isUtcTimestamp, present, unknown } from "./inventory-evidence.mjs";
import {
  checkIdleLease,
  checkResourceRow,
  generationPattern,
  listObjects,
  noGrants,
  previewStackPrefix,
  previewStageReader,
  readObject,
} from "./preview-state.mjs";

export const previewRegistryResourceType = "GCP.ArtifactRegistry.Repository";

/** Every reason an `unknown` answer can carry. */
export const previewRegistryStateReasons = Object.freeze([
  "desired-invalid",
  "state-unreadable",
  "state-changing",
  "state-unrelated",
  "state-missing",
  "state-busy",
  "state-malformed",
  "state-interrupted",
  "state-adopted",
  "state-foreign",
  "state-drifted",
]);

/** The registry stack's folder for one PR's stage. */
export const previewRegistryStagePrefix = (environmentId) =>
  previewStackPrefix(previewRegistryStack, environmentId);

/** The state object that holds the repository's row. */
export const previewRegistryStateKey = (environmentId) =>
  `${previewRegistryStagePrefix(environmentId)}${previewRegistryLogicalId}.json`;

/** The registry stage's deploy lease. */
export const previewRegistryLeaseKey = (environmentId) =>
  `${previewRegistryStagePrefix(environmentId)}__lease__.json`;

// Every top-level field Alchemy persists on a settled resource row.
const rowKeys = new Set([
  "kind",
  "resourceType",
  "namespace",
  "fqn",
  "logicalId",
  "instanceId",
  "providerVersion",
  "status",
  "downstream",
  "bindings",
  "props",
  "attr",
  "removalPolicy",
  "providerMode",
]);

// Every attribute the beta.87 provider's `toAttrs` records. Unset optional
// attributes are `undefined` and vanish from the JSON row.
const attrKeys = new Set([
  "name",
  "repositoryId",
  "project",
  "location",
  "format",
  "mode",
  "description",
  "labels",
  "registryUri",
  "kmsKeyName",
  "immutableTags",
  "cleanupPolicyDryRun",
  "sizeBytes",
  "createTime",
  "updateTime",
]);

const sizePattern = /^(?:0|[1-9][0-9]{0,19})$/;
const alchemyLabelPrefix = "alchemy-";

/** The folder's objects by name, each with a valid generation, or a failure. */
const listStage = async ({ request, accessToken, bucket, prefix, rowKey, leaseKey }) => {
  const items = await listObjects(request, accessToken, bucket, prefix);
  const objects = new Map();
  for (const item of items) {
    if (!item.name.startsWith(prefix)) return fail("state-unreadable");
    const generation = String(item.generation ?? "");
    if (!generationPattern.test(generation) || objects.has(item.name)) return fail("state-unreadable");
    objects.set(item.name, generation);
  }
  for (const name of objects.keys()) {
    if (name !== rowKey && name !== leaseKey) return fail("state-unrelated");
  }
  return objects;
};

/** The row's own fields, beyond what every stage row is checked for. */
const checkRowShape = (row) => {
  if (!Object.keys(row).every((key) => rowKeys.has(key))) return fail("state-malformed");
  if (!isString(row.instanceId) || !Number.isFinite(row.providerVersion)) return fail("state-malformed");
  // The stack declares nothing else, so nothing may depend on or bind to it.
  if (!noGrants(row.downstream) || !noGrants(row.bindings)) return fail("state-foreign");
};

/** Props are exactly the shared declaration for this PR. */
const checkProps = (props, expected) => {
  if (!isDeepStrictEqual(props, expected)) return fail("state-foreign");
};

/** Attributes describe the canonical repository as the provider records it. */
const checkAttr = (attr, { registry, labels }) => {
  if (!Object.keys(attr).every((key) => attrKeys.has(key))) return fail("state-malformed");
  if (
    attr.name !== registry.name ||
    attr.repositoryId !== registry.id ||
    attr.project !== project ||
    attr.location !== region ||
    attr.format !== "DOCKER" ||
    attr.mode !== "STANDARD_REPOSITORY" ||
    attr.kmsKeyName !== undefined ||
    (attr.registryUri !== undefined && attr.registryUri !== registry.registryUri)
  ) {
    return fail("state-foreign");
  }
  // The provider strips its own ownership labels before recording them.
  if (!isObject(attr.labels) ||
      Object.keys(attr.labels).some((key) => key.startsWith(alchemyLabelPrefix)) ||
      typeof attr.immutableTags !== "boolean" ||
      typeof attr.cleanupPolicyDryRun !== "boolean" ||
      (attr.description !== undefined && typeof attr.description !== "string") ||
      (attr.sizeBytes !== undefined && !(typeof attr.sizeBytes === "string" && sizePattern.test(attr.sizeBytes))) ||
      !isUtcTimestamp(attr.createTime, { fractionalSeconds: true }) ||
      (attr.updateTime !== undefined && !isUtcTimestamp(attr.updateTime, { fractionalSeconds: true }))) {
    return fail("state-malformed");
  }
  // Mutable settings the stack converges; a mismatch means it moved outside the stack.
  if (
    !isDeepStrictEqual(attr.labels, labels) ||
    attr.immutableTags !== true ||
    attr.cleanupPolicyDryRun !== false ||
    attr.description !== undefined
  ) {
    return fail("state-drifted");
  }
};

/** The row's identity, or a failure. `sizeBytes` and `updateTime` never guard it. */
const readRow = async ({ request, accessToken, bucket, key, generation, props, registry, labels }) => {
  const row = await readObject(request, accessToken, bucket, key, generation);
  checkResourceRow(row, { logicalId: previewRegistryLogicalId, resourceType: previewRegistryResourceType });
  checkRowShape(row);
  checkProps(row.props, props);
  checkAttr(row.attr, { registry, labels });
  return { generation, created: row.attr.createTime };
};

/**
 * Observes the PR's registry stack stage. Never throws, never writes.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<
 *   | { state: "absent" }
 *   | { state: "present", value: { generation: string, created: string } }
 *   | { state: "unknown", reason: (typeof previewRegistryStateReasons)[number] }
 * >}
 */
export const observePreviewRegistryState = async (options) => {
  let reader;
  try {
    reader = previewStageReader(options);
  } catch {
    // A hostile or missing options object reads as invalid input.
  }
  if (!reader) return unknown("desired-invalid");
  try {
    const { desired, request, accessToken, now } = reader;
    const { environment_id: environmentId, resources } = desired;
    const registry = previewImageRegistry(environmentId);
    const props = previewRegistryProps({ repositoryId: resources.repository_id, prNumber: resources.pr_number });
    if (props.repositoryId !== registry.id || resources.image_repository !== registry.image) {
      return unknown("desired-invalid");
    }
    const scope = {
      request,
      accessToken,
      bucket: resources.state.bucket,
      prefix: previewRegistryStagePrefix(environmentId),
      rowKey: previewRegistryStateKey(environmentId),
      leaseKey: previewRegistryLeaseKey(environmentId),
    };

    const before = await listStage(scope);
    let lease;
    let identity;
    if (before.size > 0) {
      if (!before.has(scope.rowKey)) return unknown("state-missing");
      if (before.has(scope.leaseKey)) {
        lease = await readObject(request, accessToken, scope.bucket, scope.leaseKey, before.get(scope.leaseKey));
        checkIdleLease(lease, now);
      }
      identity = await readRow({
        ...scope, key: scope.rowKey, generation: before.get(scope.rowKey), props, registry, labels: resources.labels,
      });
    }

    const after = await listStage(scope);
    if (!isDeepStrictEqual(after, before)) return unknown("state-changing");
    if (!identity) return absent();
    // The same lease generation still holds; it must still have lapsed now.
    if (lease !== undefined) checkIdleLease(lease, now);
    return present(identity);
  } catch (error) {
    return unknown(
      error instanceof Unknown && previewRegistryStateReasons.includes(error.reason) ? error.reason : "state-unreadable"
    );
  }
};
