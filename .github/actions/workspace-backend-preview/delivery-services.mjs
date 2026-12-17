// Read-only evidence for the Cloud Run services and direct invoker grants
// a closed, drained preview keeps while its delivery is retired one step at
// a time.
//
// `afterStep` names the state: `null` once every queue, every direct
// publisher and both admission grants are gone but no delivery step has
// run, or else the ID of the last completed step of `previewDeliverySteps`.
// Which service and invoker rows survive follows from those canonical steps
// alone. The frontend grant is out of scope here.
//
// `readDeliveryServices` reads, under an idle stage lease and generation
// pins: each surviving service, healthy at its first generation and the
// expected rollout, with exactly its own invoker grant while that row
// survives and an empty direct policy afterwards; each surviving settled
// service and invoker row; and the absence of every other service or
// invoker row. A departed service must be Google's own NOT_FOUND, and both
// regional Cloud Run lists must hold exactly the surviving services and
// their current revisions, nothing else of the PR.
//
// `verifyLiveDeliveryServices` repeats the Cloud Run side under a lease the
// caller holds, against a receipt from `readDeliveryServices`, without any
// state or lease request.
//
// Both send GETs only through the injected transport, never read an
// environment value outside the service template checks or a secret
// payload, and return `undefined` or `false` on any doubt. No provider
// message, name or payload leaves this module.
import { deliveryStage } from "./delivery-stage.mjs";
import {
  previewAdmissionGrants,
  previewServiceAccounts,
  previewServiceGrantProps,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { generationPattern } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { observeDrainedService, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { verifyRunResources } from "./cloud-run-residue.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import {
  accountUniqueIdPattern, copyDataFields, databaseEndpointPattern, digestPattern, fail, hasExactKeys, isObject,
  isString,
} from "./inventory-evidence.mjs";
import { listGeneration, previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";
import { exactPolicyEtag } from "./service-grants.mjs";
import { readServiceRow } from "./service-state.mjs";
import { branchIdPattern, deploymentPattern } from "./target.mjs";

const reason = "delivery-services-unverified";
const readerKeys = ["desired", "accessToken", "request"];
const uidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const admissionIds = new Set(Object.values(previewAdmissionGrants).map(({ logicalId }) => logicalId));

/** Exactly the reader options, copied without invoking accessors. */
const readerOf = (options) => {
  const keys = isObject(options) && Object.hasOwn(options, "now") ? [...readerKeys, "now"] : readerKeys;
  const copy = copyDataFields(options, keys);
  return copy ? previewStageReader(copy) : undefined;
};

/**
 * Per service role: whether its service and its invoker row survive. The
 * API's invoker is an admission grant, gone before the first step.
 */
const survivorsAfter = (afterStep) => {
  const stage = deliveryStage(afterStep);
  if (!stage) return;
  const {removed, roles: accounts} = stage;
  const roles = previewServiceRoles.map((role) => {
    const serviceId = previewServiceLogicalIds[role];
    const invokerId = previewServiceInvokerLogicalIds[role];
    const service = !removed.has(serviceId);
    const grant = service && !removed.has(invokerId) && !admissionIds.has(invokerId);
    return { role, serviceId, invokerId, service, grant };
  });
  return { roles, accounts, serving: roles.filter(({ service }) => service).map(({ role }) => role) };
};

/** The approved rollout and writer the services must still be bound to. */
const validExpected = (desired, expected) => {
  if (!isObject(expected) || !isObject(expected.rollout)) return false;
  const { rollout, writerEndpoint } = expected;
  return rollout.environment_id === desired.environment_id &&
    rollout.head_sha === desired.version.head_sha &&
    isString(rollout.deployment_id) && deploymentPattern.test(rollout.deployment_id) &&
    isString(rollout.database_branch_id) && branchIdPattern.test(rollout.database_branch_id) &&
    isString(rollout.image_digest) && digestPattern.test(rollout.image_digest) &&
    rollout.image === `${desired.resources.image_repository}@${rollout.image_digest}` &&
    isString(writerEndpoint) && databaseEndpointPattern.test(writerEndpoint);
};

/** Exactly the accounts still present, each with a generation and unique ID. */
const validAccounts = (accounts, roles) =>
  isObject(accounts) && hasExactKeys(accounts, roles) && roles.every((role) => {
    const account = accounts[role];
    return isObject(account) && hasExactKeys(account, ["generation", "uniqueId"]) &&
      isString(account.generation) && generationPattern.test(account.generation) &&
      isString(account.uniqueId) && accountUniqueIdPattern.test(account.uniqueId);
  });

/** The direct policy a surviving service holds: its own invoker, or none. */
const bindingsFor = (desired, { role, grant }) =>
  grant ? [{ role: "roles/run.invoker", members: [previewServiceGrantProps(desired.resources, role).member] }] : [];

/**
 * One surviving service, live: healthy, at its first generation and first
 * database secret version, bound to the expected rollout and writer, with
 * exactly the policy its step allows. Returns its observed value and
 * policy etag, or fails.
 */
const observeSurvivor = async (reader, expected, entry) => {
  const { desired, accessToken, request } = reader;
  const { rollout, writerEndpoint } = expected;
  const observed = await observeDrainedService({ desired, role: entry.role, accessToken, request });
  if (!observed) return fail(reason);
  const { value, healthy, policy } = observed;
  if (
    healthy !== true ||
    value.name !== desired.resources.services[entry.role] ||
    value.service_generation !== "1" ||
    value.database_version !== "1" ||
    !isString(value.service_uid) || !uidPattern.test(value.service_uid) ||
    value.commit_sha !== rollout.head_sha ||
    value.image_digest !== rollout.image_digest ||
    value.deployment_id !== rollout.deployment_id ||
    value.database_branch_id !== rollout.database_branch_id ||
    value.branch_tag !== desired.branch.backend_branch_tag ||
    value.database_endpoint !== writerEndpoint
  ) return fail(reason);
  return { value, etag: exactPolicyEtag(policy, bindingsFor(desired, entry)) };
};

/** Only Google's own NOT_FOUND for the exact service counts as gone. */
const requireDeparted = async ({ desired, accessToken, request }, { role }) => {
  if (await observeDrainedService({ desired, role, accessToken, request }) !== undefined) fail(reason);
};

const once = (run) => {
  let result;
  return () => (result ??= run());
};

const readItem = async (reader, expected, accounts, listed, { kind, entry, key }) => {
  const { desired, accessToken, request } = reader;
  const { bucket } = desired.resources.state;
  if (kind === "grant") {
    if (!entry.grant) {
      if (await listGeneration(request, accessToken, bucket, key) !== undefined) fail(reason);
      return { key, identity: { generation: undefined } };
    }
    const grant = previewServiceGrantProps(desired.resources, entry.role);
    const row = await readMemberRow(reader, { key, logicalId: entry.invokerId, grant });
    if (!row.identity) fail(reason);
    return { key, identity: { generation: row.identity.generation } };
  }
  if (!entry.service) {
    if (await listGeneration(request, accessToken, bucket, key) !== undefined) fail(reason);
    await requireDeparted(reader, entry);
    if (!(await listed())) fail(reason);
    return { key, identity: { generation: undefined } };
  }
  const { value, etag } = await observeSurvivor(reader, expected, entry);
  const row = await readServiceRow({ role: entry.role, desired, accessToken, request, value });
  const runtime = accounts[previewServiceAccounts[entry.role].runtime];
  if (row.key !== key || row.identity.runtimeUniqueId !== runtime?.uniqueId) fail(reason);
  if (!(await listed())) fail(reason);
  return { key, identity: { generation: row.identity.generation, uid: row.identity.uid, etag } };
};

/**
 * Reads the services and service invoker grants that survive `afterStep`
 * of a closed, drained preview. Returns `identities`, each surviving
 * service's Cloud Run `uid` by its logical ID; `grants`, each surviving
 * service's live direct policy etag by its invoker's logical ID, an emptied
 * policy included; and `generations`, the state generation of each
 * surviving service and invoker row by logical ID. Excludes the frontend
 * grant. After the last service step all three are empty.
 *
 * Returns `undefined` on any doubt: input other than exactly the reader
 * options, an `afterStep` other than `null` or a canonical step ID, an
 * expected rollout or writer the environment does not name, accounts other
 * than exactly the present ones, a busy, changing or migrated lease, any
 * row that moved, appeared or is not the settled declared one, a runtime
 * unique ID other than the account's, a service that is unhealthy, foreign,
 * reconfigured or past its first generation, a policy other than the one
 * its step allows, a departed service Google does not affirm as NOT_FOUND,
 * or any regional service or revision of the PR beyond the survivors'
 * current ones. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @param {string | null} afterStep
 * @param {{ rollout: { environment_id: string, head_sha: string, deployment_id: string,
 *   database_branch_id: string, image_digest: string, image: string }, writerEndpoint: string }} expected
 * @param {Record<string, { generation: string, uniqueId: string }>} accounts
 * @returns {Promise<{ identities: Record<string, string>, grants: Record<string, string>,
 *   generations: Record<string, string> } | undefined>}
 */
export const readDeliveryServices = async (options, afterStep, expected, accounts) => {
  try {
    const reader = readerOf(options);
    const plan = survivorsAfter(afterStep);
    if (!reader || !plan || !validExpected(reader.desired, expected) || !validAccounts(accounts, plan.accounts)) {
      return undefined;
    }
    const environmentId = reader.desired.environment_id;
    const items = plan.roles.flatMap((entry) => [
      { kind: "service", entry, key: previewStateKey(environmentId, entry.serviceId) },
      { kind: "grant", entry, key: previewStateKey(environmentId, entry.invokerId) },
    ]);
    const listed = once(() => verifyRunResources(reader, plan.serving));
    const present = (item) => item.kind === "service" ? item.entry.service : item.entry.grant;
    const identities = await readStableRows(
      reader, items,
      (item) => readItem(reader, expected, accounts, listed, item),
      (values) => values.every((value, index) => isObject(value) && (value.generation !== undefined) === present(items[index]))
    );
    if (!identities) return undefined;
    const receipt = { identities: {}, grants: {}, generations: {} };
    items.forEach((item, index) => {
      const identity = identities[index];
      if (!present(item)) return;
      receipt.generations[item.kind === "service" ? item.entry.serviceId : item.entry.invokerId] = identity.generation;
      if (item.kind !== "service") return;
      receipt.identities[item.entry.serviceId] = identity.uid;
      receipt.grants[item.entry.invokerId] = identity.etag;
    });
    const uids = Object.values(receipt.identities);
    return new Set(uids).size === uids.length ? receipt : undefined;
  } catch {
    return undefined;
  }
};

/** The receipt's surviving identities exactly, and a policy for each. */
const validReceipt = (receipt, roles) => {
  if (!isObject(receipt) || !isObject(receipt.identities) || !isObject(receipt.grants)) return false;
  const surviving = roles.filter(({ service }) => service);
  return hasExactKeys(receipt.identities, surviving.map(({ serviceId }) => serviceId)) &&
    roles.every(({ service, invokerId }) => service
      ? isString(receipt.grants[invokerId]) && Object.hasOwn(receipt.grants, invokerId)
      : !Object.hasOwn(receipt.grants, invokerId));
};

/**
 * Under a stage lease the caller holds, whether Cloud Run still shows
 * exactly what `readDeliveryServices` returned for `afterStep`: each
 * surviving service under the same checks, with the receipt's `uid` and
 * policy etag, each departed service NOT_FOUND, and no other regional
 * service or revision of the PR. `receipt.identities` must name exactly the
 * surviving services and `receipt.grants` their invokers and no departed
 * one; other grant keys and `generations` are ignored. Sends no state or
 * lease request. Returns false on any doubt. Never throws.
 * @param {Parameters<typeof readDeliveryServices>[0]} options
 * @param {string | null} afterStep
 * @param {Parameters<typeof readDeliveryServices>[2]} expected
 * @param {{ identities: Record<string, string>, grants: Record<string, string> }} receipt
 * @returns {Promise<boolean>}
 */
export const verifyLiveDeliveryServices = async (options, afterStep, expected, receipt) => {
  try {
    const reader = readerOf(options);
    const plan = survivorsAfter(afterStep);
    if (!reader || !plan || !validExpected(reader.desired, expected) || !validReceipt(receipt, plan.roles)) {
      return false;
    }
    const checks = plan.roles.map(async (entry) => {
      if (!entry.service) {
        await requireDeparted(reader, entry);
        return true;
      }
      const { value, etag } = await observeSurvivor(reader, expected, entry);
      return value.service_uid === receipt.identities[entry.serviceId] && etag === receipt.grants[entry.invokerId];
    });
    const results = await Promise.allSettled([...checks, verifyRunResources(reader, plan.serving)]);
    return results.every(({ status, value }) => status === "fulfilled" && value === true);
  } catch {
    return false;
  }
};
