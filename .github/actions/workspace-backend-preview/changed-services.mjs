// Read-only evidence for one PR's Cloud Run services and direct invoker
// grants while an incoming head (B) replaces its outgoing head (A) one
// service at a time, with every publisher and the API's admission closed.
//
// `expected.history` lists the PR's earlier verified heads, oldest first,
// exactly as `copyRolloutHistory` takes them; its last is A. `through` names
// the last role moved to B in `previewRolloutOrder`, or null before any
// moved. Each role serves A until it is in that moved prefix, then B. A
// service's Cloud Run generation counts its heads: `history.length` at A,
// one more at B.
//
// `readChangedServices` reads, under an idle stage lease and generation
// pins: `verifyChangedRevisions` over every retained revision; each
// service, healthy, serving exactly its expected head's revision under only
// that revision's tag at 100%, bound to that head's deployment, digest,
// branch, first database secret version and writer; the API's direct
// policy empty and each worker's holding exactly its own invoker; each
// service's settled row, `created` at generation 1 and `updated` above,
// with no `old` field and its runtime's recorded unique ID; each worker's
// invoker row; and the absence of the API's invoker row.
//
// `verifyLiveChangedServices` repeats the Cloud Run side under a lease the
// caller holds, against a receipt from `readChangedServices`, without any
// state or lease request.
//
// Both send GETs only through the injected transport, return `undefined`
// or `false` on any doubt and send nothing on invalid input. The frontend
// grant, state listings, the foundation, builds and images are the
// caller's concern. No provider message, name or payload leaves this
// module.
import { resourceEtagPattern, uidPattern } from "./cloud-run-resources.mjs";
import {
  previewRevisionTag,
  previewServiceAccounts,
  previewServiceGrantProps,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { generationPattern } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { previewRolloutOrder, verifyChangedRevisions } from "./changed-revisions.mjs";
import { observeDrainedService, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { deliveryStage } from "./delivery-stage.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import {
  accountUniqueIdPattern, copyDataFields, databaseEndpointPattern, digestPattern, fail, hasExactKeys, isObject,
  isString, isUtcTimestamp,
} from "./inventory-evidence.mjs";
import { listGeneration, previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";
import { copyRolloutHistory } from "./rollout-history.mjs";
import { exactPolicyEtag } from "./service-grants.mjs";
import { readServiceRow } from "./service-state.mjs";
import { branchIdPattern, deploymentPattern } from "./target.mjs";

const reason = "changed-services-unverified";
const readerKeys = ["desired", "accessToken", "request"];
const expectedKeys = ["history", "through", "rollout", "writerEndpoint"];
const pinKeys = ["uid", "createTime", "generation", "etag"];
const invoker = "roles/run.invoker";
// Before any delivery step: every account of the stage is present.
const accountRoles = deliveryStage(null).roles;

/** Exactly the reader options, copied without invoking accessors. */
const readerOf = (options) => {
  const keys = isObject(options) && Object.hasOwn(options, "now") ? [...readerKeys, "now"] : readerKeys;
  const copy = copyDataFields(options, keys);
  return copy ? previewStageReader(copy) : undefined;
};

/**
 * The validated rollout, or undefined: B is the desired head and its own
 * deployment; every head shares one branch and writer; `through` is null or
 * a role in `previewRolloutOrder`.
 */
const planOf = (desired, expected, admitted = false) => {
  const copy = copyDataFields(expected, expectedKeys);
  if (!copy || !isObject(copy.rollout)) return;
  const { history, through, rollout, writerEndpoint } = copy;
  const heads = copyRolloutHistory(history, desired.version.head_sha);
  if (!heads) return;
  if (through !== null && (!isString(through) || !previewRolloutOrder.includes(through))) return;
  const [first] = heads;
  if (
    rollout.environment_id !== desired.environment_id ||
    rollout.head_sha !== desired.version.head_sha ||
    !isString(rollout.deployment_id) || !deploymentPattern.test(rollout.deployment_id) ||
    heads.some((head) => head.deployment_id === rollout.deployment_id) ||
    !isString(rollout.database_branch_id) || !branchIdPattern.test(rollout.database_branch_id) ||
    rollout.database_branch_id !== first.database_branch_id ||
    !isString(rollout.image_digest) || !digestPattern.test(rollout.image_digest) ||
    rollout.image !== `${desired.resources.image_repository}@${rollout.image_digest}` ||
    !isString(writerEndpoint) || !databaseEndpointPattern.test(writerEndpoint) ||
    writerEndpoint !== first.writer_endpoint
  ) return;
  const incoming = {
    head_sha: rollout.head_sha,
    deployment_id: rollout.deployment_id,
    image_digest: rollout.image_digest,
    database_branch_id: rollout.database_branch_id,
    writer_endpoint: writerEndpoint,
  };
  if (admitted && through !== "api") return;
  return servicePlan(heads, through, desired, incoming, admitted);
};

// A build has no incoming image yet. Every service still serves the
// last approved generation and can be verified without inventing a digest.
const servicePlan = (heads, through, desired, incoming, admitted = false) => {
  const outgoing = heads.at(-1);
  const moved = through === null ? [] : previewRolloutOrder.slice(0, previewRolloutOrder.indexOf(through) + 1);
  const entries = previewServiceRoles.map((role) => {
    const isMoved = moved.includes(role);
    const bindings = role === "api" && !admitted
      ? []
      : [{ role: invoker, members: [previewServiceGrantProps(desired.resources, role).member] }];
    return {
      role,
      serviceId: previewServiceLogicalIds[role],
      invokerId: previewServiceInvokerLogicalIds[role],
      head: isMoved ? incoming : outgoing,
      generation: String(isMoved ? heads.length + 1 : heads.length),
      bindings,
    };
  });
  return { history: heads, through, entries };
};

/** Exactly the five accounts, each with a generation and unique ID. */
const validAccounts = (accounts) =>
  isObject(accounts) && hasExactKeys(accounts, accountRoles) && accountRoles.every((role) => {
    const account = accounts[role];
    return isObject(account) && hasExactKeys(account, ["generation", "uniqueId"]) &&
      isString(account.generation) && generationPattern.test(account.generation) &&
      isString(account.uniqueId) && accountUniqueIdPattern.test(account.uniqueId);
  });

/** Every retained revision of the PR, and nothing else, while it rolls out. */
const revisionsHold = ({ desired, accessToken, request }, plan) => verifyChangedRevisions({
  desired, accessToken, request, history: plan.history, through: plan.through, roles: [...previewRolloutOrder],
});

// A ready traffic status alone can hide a second tag or a requested
// change that Cloud Run has yet to reconcile. Check both versions.
const routesOnly = (routes, desired, serviceName, tag) =>
  Array.isArray(routes) && routes.length === 1 &&
  routes[0].type === "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION" &&
  routes[0].tag === tag && routes[0].percent === 100 &&
  namesRevision(routes[0].revision, desired, serviceName, serviceName + "-" + tag);

/**
 * One role's service, live, at its expected head and generation, serving
 * only that head's revision under only its tag, with exactly the policy the
 * rollout allows. Returns its observed value, pins and policy etag, or
 * fails.
 */
const observeRole = async ({ desired, accessToken, request }, entry) => {
  const observed = await observeDrainedService({ desired, role: entry.role, accessToken, request });
  if (!observed) return fail(reason);
  const { value, healthy, service, policy } = observed;
  const { head } = entry;
  const serviceName = desired.resources.services[entry.role];
  const tag = previewRevisionTag(head.head_sha);
  if (
    healthy !== true ||
    value.name !== serviceName ||
    value.service_generation !== entry.generation ||
    value.database_version !== "1" ||
    !isString(value.service_uid) || !uidPattern.test(value.service_uid) ||
    !isUtcTimestamp(value.service_create_time, { fractionalSeconds: true }) ||
    !isString(service.etag) || !resourceEtagPattern.test(service.etag) ||
    value.commit_sha !== head.head_sha ||
    value.image_digest !== head.image_digest ||
    value.deployment_id !== head.deployment_id ||
    value.database_branch_id !== head.database_branch_id ||
    value.database_endpoint !== head.writer_endpoint ||
    value.branch_tag !== desired.branch.backend_branch_tag ||
    !routesOnly(service.traffic, desired, serviceName, tag) ||
    !routesOnly(service.trafficStatuses, desired, serviceName, tag)
  ) return fail(reason);
  return {
    value,
    tag,
    pin: {
      uid: value.service_uid,
      createTime: value.service_create_time,
      generation: value.service_generation,
      etag: service.etag,
    },
    etag: exactPolicyEtag(policy, entry.bindings),
  };
};

/** A revision reference names exactly `revision` of this service. */
const namesRevision = (reference, desired, serviceName, revision) => {
  const { project, region } = desired.resources;
  return reference === revision ||
    reference === `projects/${project}/locations/${region}/services/${serviceName}/revisions/${revision}`;
};

const once = (run) => {
  let result;
  return () => (result ??= run());
};

const readItem = async (reader, plan, accounts, revisions, { kind, entry, key }) => {
  const { desired, accessToken, request } = reader;
  if (kind === "grant") {
    if (entry.bindings.length === 0) {
      if (await listGeneration(request, accessToken, desired.resources.state.bucket, key) !== undefined) fail(reason);
      return { key, identity: { generation: undefined } };
    }
    const grant = previewServiceGrantProps(desired.resources, entry.role);
    const row = await readMemberRow(reader, { key, logicalId: entry.invokerId, grant });
    if (!row.identity) fail(reason);
    return { key, identity: { generation: row.identity.generation } };
  }
  const { value, tag, pin, etag } = await observeRole(reader, entry);
  const row = await readServiceRow({ role: entry.role, desired, accessToken, request, value, revisionTag: tag });
  const runtime = accounts[previewServiceAccounts[entry.role].runtime];
  if (
    row.key !== key ||
    row.identity.runtimeUniqueId !== runtime.uniqueId ||
    row.status !== (entry.generation === "1" ? "created" : "updated") ||
    row.hasOld !== false
  ) fail(reason);
  if ((await revisions()) !== true) fail(reason);
  return { key, identity: { generation: row.identity.generation, uid: pin.uid, etag, pin } };
};

/**
 * Reads the PR's services and service invoker grants while its incoming
 * head rolls out. Returns `identities`, each service's Cloud Run `uid` by
 * its logical ID; `grants`, each service's live direct policy etag by its
 * invoker's logical ID, the API's empty policy included; `generations`, the
 * state generation of each service row and each worker's invoker row by
 * logical ID, as `readDeliveryServices` returns them before any delivery
 * step; and `pins`, each role's service `uid`, `createTime`, Cloud Run
 * `generation` and `etag`.
 *
 * Returns `undefined` on any doubt: input other than exactly the reader
 * options, a history `copyRolloutHistory` refuses, a `through` outside
 * `previewRolloutOrder`, a rollout other than the desired head's own
 * distinct deployment on the history's branch and writer, accounts other
 * than exactly the five, a busy, changing or migrated lease, any row that
 * moved, appeared or is not the settled declared one, a retained revision
 * `verifyChangedRevisions` refuses, a service that is unhealthy, foreign,
 * at another head, generation or tag, or holding another policy, or a
 * duplicate `uid`. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @param {{
 *   history: readonly { head_sha: string, deployment_id: string, image_digest: string, database_branch_id: string,
 *     writer_endpoint: string }[],
 *   through: null | "tasks-worker" | "scheduler-worker" | "api",
 *   rollout: { environment_id: string, head_sha: string, deployment_id: string, database_branch_id: string,
 *     image_digest: string, image: string },
 *   writerEndpoint: string,
 * }} expected
 * @param {Record<string, { generation: string, uniqueId: string }>} accounts
 * @returns {Promise<{ identities: Record<string, string>, grants: Record<string, string>,
 *   generations: Record<string, string>,
 *   pins: Record<string, { uid: string, createTime: string, generation: string, etag: string }> } | undefined>}
 */
export const readChangedServices = (options, expected, accounts) =>
  readStage(options, accounts, (desired) => planOf(desired, expected));

// An API invoker can be present again only after all services moved.
export const readReopenedServices = (options, expected, accounts) =>
  readStage(options, accounts, (desired) => planOf(desired, expected, true));

export const readOutgoingServices = (options, history, accounts) =>
  readStage(options, accounts, (desired) => {
    const heads = copyRolloutHistory(history, desired.version.head_sha);
    return heads && servicePlan(heads, null, desired);
  });

const readStage = async (options, accounts, planFor) => {
  try {
    const reader = readerOf(options);
    const plan = reader && planFor(reader.desired);
    if (!plan || !validAccounts(accounts)) return undefined;
    const environmentId = reader.desired.environment_id;
    const items = plan.entries.flatMap((entry) => [
      { kind: "service", entry, key: previewStateKey(environmentId, entry.serviceId) },
      { kind: "grant", entry, key: previewStateKey(environmentId, entry.invokerId) },
    ]);
    const revisions = once(() => revisionsHold(reader, plan));
    const present = (item) => item.kind === "service" || item.entry.bindings.length > 0;
    const identities = await readStableRows(
      reader, items,
      (item) => readItem(reader, plan, accounts, revisions, item),
      (values) => values.every((value, index) => isObject(value) && (value.generation !== undefined) === present(items[index]))
    );
    if (!identities) return undefined;
    const receipt = { identities: {}, grants: {}, generations: {}, pins: {} };
    items.forEach((item, index) => {
      const identity = identities[index];
      if (!present(item)) return;
      receipt.generations[item.kind === "service" ? item.entry.serviceId : item.entry.invokerId] = identity.generation;
      if (item.kind !== "service") return;
      receipt.identities[item.entry.serviceId] = identity.uid;
      receipt.grants[item.entry.invokerId] = identity.etag;
      receipt.pins[item.entry.role] = identity.pin;
    });
    const uids = Object.values(receipt.identities);
    return new Set(uids).size === uids.length ? receipt : undefined;
  } catch {
    return undefined;
  }
};

/** A receipt naming exactly the three services, their invokers and pins. */
const receiptOf = (receipt, plan) => {
  if (!isObject(receipt) || !isObject(receipt.identities) || !isObject(receipt.grants) || !isObject(receipt.pins)) {
    return;
  }
  const { entries } = plan;
  if (
    !hasExactKeys(receipt.identities, entries.map(({ serviceId }) => serviceId)) ||
    !hasExactKeys(receipt.grants, entries.map(({ invokerId }) => invokerId)) ||
    !hasExactKeys(receipt.pins, entries.map(({ role }) => role))
  ) return;
  const pins = {};
  for (const { role, serviceId, invokerId } of entries) {
    const pin = copyDataFields(receipt.pins[role], pinKeys);
    if (
      !pin || !pinKeys.every((key) => isString(pin[key])) ||
      !isString(receipt.identities[serviceId]) || receipt.identities[serviceId] !== pin.uid ||
      !isString(receipt.grants[invokerId])
    ) return;
    pins[role] = pin;
  }
  return { identities: { ...receipt.identities }, grants: { ...receipt.grants }, pins };
};

/**
 * Under a stage lease the caller holds, whether Cloud Run still shows
 * exactly what `readChangedServices` returned for the same `expected`: every
 * retained revision as `verifyChangedRevisions` requires, and each service
 * under the same checks with the receipt's `uid`, pins and policy etag.
 * `receipt.identities`, `receipt.grants` and `receipt.pins` must name
 * exactly the three services, their invokers and roles; `generations` is
 * ignored. Sends no state or lease request. Returns false on any doubt.
 * Never throws.
 * @param {Parameters<typeof readChangedServices>[0]} options
 * @param {Parameters<typeof readChangedServices>[1]} expected
 * @param {NonNullable<Awaited<ReturnType<typeof readChangedServices>>>} receipt
 * @returns {Promise<boolean>}
 */
export const verifyLiveChangedServices = (options, expected, receipt) =>
  verifyLive(options, expected, receipt, false);

export const verifyLiveReopenedServices = (options, expected, receipt) =>
  verifyLive(options, expected, receipt, true);

const verifyLive = async (options, expected, receipt, admitted) => {
  try {
    const reader = readerOf(options);
    const plan = reader && planOf(reader.desired, expected, admitted);
    const pinned = plan && receiptOf(receipt, plan);
    if (!pinned) return false;
    const checks = plan.entries.map(async (entry) => {
      const { pin, etag } = await observeRole(reader, entry);
      return pin.uid === pinned.identities[entry.serviceId] &&
        pinKeys.every((key) => pin[key] === pinned.pins[entry.role][key]) &&
        etag === pinned.grants[entry.invokerId];
    });
    const results = await Promise.allSettled([...checks, revisionsHold(reader, plan)]);
    return results.every(({ status, value }) => status === "fulfilled" && value === true);
  } catch {
    return false;
  }
};
