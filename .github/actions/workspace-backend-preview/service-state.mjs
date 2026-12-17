// Read-only Alchemy state identities of one PR's preview Cloud Run services.
//
// `readPreviewServiceIdentities` is a reuse gate: it answers only whether
// every service the per-PR stack declares is recorded in the stage's own
// state, settled and matching the live service the Cloud Run inventory
// already observed, and if so which state generation, service `uid`, Cloud
// Run generation and creation time each holds. It never reports absence. A
// missing row or observation, like any other doubt, returns `undefined`.
//
// It sends no Cloud Run request of its own. The live side is the `present`
// evidence `observePreviewServices` returned for each role, carrying the
// service's `uid`, generation and creation time. Each service's row sits at
// the top level of the stack under its exact logical ID, settled and never
// adopted, with the declared service ID and location, and attributes that
// name the canonical service, keep the observed `uid`, generation and
// creation time, have the desired head's revision as both the latest created
// and the latest ready one, run as the role's runtime account, keep the
// invoker check on and hold no Alchemy-managed identity or grants. A service
// recreated under the same name has another `uid` and fails; one changed
// outside the stack has another generation and fails.
//
// The stage's deploy lease is checked before and after the reads, and every
// row listing is read again at the end, so a deploy that moved the state
// meanwhile reads as doubt. Nothing is written. Redirects are refused, and
// no provider message, name or payload leaves this module.
import { uidPattern } from "./cloud-run-resources.mjs";
import {
  previewServiceAccounts,
  previewServiceLogicalIds,
  previewSandboxProject as project,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accountUniqueIdPattern, fail, isObject, isString, isUtcTimestamp } from "./inventory-evidence.mjs";
import { checkResourceRow, listGeneration, noGrants, previewStageReader, previewStateKey, readObject, readStableRoleIdentities } from "./preview-state.mjs";

const resourceType = "GCP.Run.Service";
const roles = Object.freeze(Object.keys(previewServiceLogicalIds));
// Cloud Run reports its int64 generation as a decimal string.
const serviceGenerationPattern = /^[1-9][0-9]{0,18}$/;
// Every attribute the provider records for a service. Unset optional
// attributes are `undefined` and vanish from the JSON row.
const attrKeys = new Set([
  "name",
  "serviceId",
  "project",
  "location",
  "labels",
  "annotations",
  "description",
  "uri",
  "urls",
  "uid",
  "ingress",
  "invokerIamDisabled",
  "latestCreatedRevision",
  "latestReadyRevision",
  "terminalConditionState",
  "reconciling",
  "generation",
  "createTime",
  "updateTime",
  "serviceAccount",
  "managedServiceAccount",
  "serviceAccountUniqueId",
  "iamGrants",
  "codeHash",
]);

/** The state object that holds one role's service row. */
export const previewServiceStateKey = (environmentId, role) =>
  previewStateKey(environmentId, previewServiceLogicalIds[role]);

/** The live identity the inventory observed for one role, or a failure. */
const observedIdentity = (services, role, serviceId) => {
  const entry = services[role];
  return identityOf(isObject(entry) && entry.state === "present" ? entry.value : undefined, serviceId);
};

const identityOf = (value, serviceId) => {
  if (
    !isObject(value) ||
    value.name !== serviceId ||
    typeof value.service_uid !== "string" ||
    !uidPattern.test(value.service_uid) ||
    typeof value.service_generation !== "string" ||
    !serviceGenerationPattern.test(value.service_generation) ||
    !isUtcTimestamp(value.service_create_time, { fractionalSeconds: true })
  ) {
    return fail("evidence-invalid");
  }
  return {
    uid: value.service_uid,
    serviceGeneration: value.service_generation,
    createTime: value.service_create_time,
  };
};

/** A revision reference names exactly `revision` of this service. */
const namesRevision = (value, serviceName, revision) =>
  isString(value) && (value === revision || value === `${serviceName}/revisions/${revision}`);

/** The row's props and attributes describe the observed, canonical service at the desired head. */
const checkServiceRow = (row, { serviceId, location, revision, serviceAccount, observed }) => {
  const { props, attr } = row;
  if (props.serviceId !== serviceId || props.location !== location) return fail("state-foreign");
  if (!Object.keys(attr).every((key) => attrKeys.has(key))) return fail("state-foreign");
  const name = `projects/${project}/locations/${location}/services/${serviceId}`;
  if (
    attr.name !== name ||
    attr.serviceId !== serviceId ||
    attr.project !== project ||
    attr.location !== location ||
    attr.invokerIamDisabled !== false ||
    attr.reconciling !== false ||
    attr.managedServiceAccount !== false ||
    attr.serviceAccount !== serviceAccount ||
    !isString(attr.serviceAccountUniqueId) ||
    !accountUniqueIdPattern.test(attr.serviceAccountUniqueId) ||
    !noGrants(attr.iamGrants) ||
    !noGrants(row.bindings)
  ) {
    return fail("state-foreign");
  }
  if (!namesRevision(attr.latestReadyRevision, name, revision) ||
      !namesRevision(attr.latestCreatedRevision, name, revision)) {
    return fail("state-stale");
  }
  if (
    attr.uid !== observed.uid ||
    attr.generation !== observed.serviceGeneration ||
    attr.createTime !== observed.createTime
  ) {
    return fail("state-drifted");
  }
};

const readService = async ({
  role, desired, accessToken, request, observed, revisionTag = desired.version.revision_tag,
}) => {
  const { state, region } = desired.resources;
  const logicalId = previewServiceLogicalIds[role];
  const serviceId = desired.resources.services[role];
  const key = previewServiceStateKey(desired.environment_id, role);

  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return fail("state-missing");
  const row = await readObject(request, accessToken, state.bucket, key, generation);
  checkResourceRow(row, { logicalId, resourceType });
  checkServiceRow(row, {
    serviceId,
    location: region,
    revision: `${serviceId}-${revisionTag}`,
    serviceAccount: desired.resources.service_accounts[previewServiceAccounts[role].runtime],
    observed,
  });
  return {
    key,
    identity: { generation, ...observed, runtimeUniqueId: row.attr.serviceAccountUniqueId },
    status: row.status,
    hasOld: Object.hasOwn(row, "old"),
  };
};

/**
 * One role's settled service row against the `value` of a live observation
 * of that same service, as `readService` reads it for reuse: `{ key,
 * identity, status, hasOld }`, the identity adding the row's generation and
 * the runtime's recorded unique ID to the observed `uid`, generation and
 * creation time; `status` is the row's settled status and `hasOld` whether
 * it still carries an `old` field. The row's latest revisions must be
 * `revisionTag`'s, by default the desired head's. Throws on any doubt,
 * including a missing row. Call it inside `readStableRows` with a canonical
 * stage reader.
 */
export const readServiceRow = ({ role, desired, accessToken, request, value, revisionTag }) =>
  readService({
    role, desired, accessToken, request, revisionTag,
    observed: identityOf(value, desired.resources.services[role]),
  });

// A new principal may reuse a deleted runtime's email. The service row
// records the account the provider actually resolved during deployment.
export const matchesServiceRuntimes = (services, accounts) => roles.every((role) => {
  const account = accounts?.[previewServiceAccounts[role].runtime];
  return isString(account?.uniqueId) && services?.[role]?.runtimeUniqueId === account.uniqueId;
});

/**
 * Reads the PR's own Cloud Run service rows for reuse. Returns, for every
 * role, the generation of its state row and the service's `uid`, Cloud Run
 * generation and creation time, only when every row is the stage's own,
 * settled at the desired head and agrees with the observed live service, and
 * no row moved across the reads. Returns `undefined` on any doubt, including
 * a missing row or an observation that is not `present`. Never throws, never
 * writes and never reads Cloud Run.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 *   services: Record<string, import("../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs").Evidence>,
 * }} options
 * @returns {Promise<Record<keyof typeof previewServiceLogicalIds, { generation: string, uid: string, runtimeUniqueId: string, serviceGeneration: string, createTime: string }> | undefined>}
 */
export const readPreviewServiceIdentities = async (options) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    const { services } = options;
    const serviceIds = reader.desired.resources.services;
    if (!isObject(services) || Object.keys(serviceIds).sort().join() !== [...roles].sort().join()) {
      return undefined;
    }
    // Judge the observation before any read; it never changes afterwards.
    const observed = Object.fromEntries(
      roles.map((role) => [role, observedIdentity(services, role, serviceIds[role])])
    );
    if (new Set(roles.map((role) => observed[role].uid)).size !== roles.length) return undefined;
    return await readStableRoleIdentities(
      reader, roles,
      (input) => readService({ ...input, observed: observed[input.role] }),
      (service) => service.uid
    );
  } catch {
    return undefined;
  }
};
