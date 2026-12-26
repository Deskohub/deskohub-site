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
// `readUpdatedDeliveryServices` and `verifyLiveUpdatedDeliveryServices` do
// the same for a preview that a later push updated in place: `expected`
// also carries `history`, the PR's earlier verified heads, oldest first, in
// `copyRolloutHistory`'s shape. Each surviving service is then at Cloud Run
// generation `history.length + 1`, serving only the desired head's revision
// under only its tag at 100%, its settled row `updated` with no `old`, and
// the regional lists must hold exactly what `verifyChangedRevisions`
// requires of the surviving roles once every role has moved: each one's
// historical revisions, each still bound to its head, and its current one.
// The updated receipt includes one service pin per surviving role. Recheck
// its exact generation, uid, creation time and etag even under the lease.
// The first-head pair never accepts a generation other than the first.
//
// Both send GETs only through the injected transport, never read an
// environment value outside the service template checks or a secret
// payload, and return `undefined` or `false` on any doubt. No provider
// message, name or payload leaves this module.
import { isDeepStrictEqual } from "node:util";
import { deliveryStage } from "./delivery-stage.mjs";
import {
  previewAdmissionGrants,
  previewServiceAccounts,
  previewServiceGrantProps,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { verifyChangedRevisions } from "./changed-revisions.mjs";
import { observeDrainedService, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { verifyRunResources } from "./cloud-run-residue.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import {
  fail, hasExactKeys, isObject, once,
  isString,
} from "./inventory-evidence.mjs";
import { listGeneration, previewStateKey, readStableRows } from "./preview-state.mjs";
import { exactPolicyEtag } from "./service-grants.mjs";
import { readServiceRow } from "./service-state.mjs";
import { uidPattern } from "./cloud-run-resources.mjs";
import {
  bindingOf, historyOf, servicePin, serviceReader, routesOnly, validAccounts,
} from "./service-rollout-evidence.mjs";

const reason = "delivery-services-unverified";
const admissionIds = new Set(Object.values(previewAdmissionGrants).map(({ logicalId }) => logicalId));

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

/**
 * Everything one read checks against, or undefined: the survivors of
 * `afterStep`, the bound rollout and the services' expected generation.
 * The first head has no history and its services their first generation;
 * an update keeps its history and counts one generation per head.
 */
const planOf = (desired, afterStep, expected, updated) => {
  const stage = survivorsAfter(afterStep);
  const binding = stage && bindingOf(desired, expected);
  if (!binding) return;
  if (!updated) return { ...stage, binding, history: undefined, generation: "1" };
  const history = historyOf(desired, expected, binding);
  return history && { ...stage, binding, history, generation: String(history.length + 1) };
};

/** The direct policy a surviving service holds: its own invoker, or none. */
const bindingsFor = (desired, { role, grant }) =>
  grant ? [{ role: "roles/run.invoker", members: [previewServiceGrantProps(desired.resources, role).member] }] : [];

/**
 * One surviving service, live: healthy, at the plan's generation and the
 * first database secret version, bound to the expected rollout and writer,
 * with exactly the policy its step allows. An updated service must also
 * request and report only the desired head's tag at 100%. Returns its
 * observed value and policy etag, or fails.
 */
const observeSurvivor = async (reader, plan, entry) => {
  const { desired, accessToken, request } = reader;
  const { binding } = plan;
  const observed = await observeDrainedService({ desired, role: entry.role, accessToken, request });
  if (!observed) return fail(reason);
  const { value, healthy, policy, service } = observed;
  const serviceName = desired.resources.services[entry.role];
  const { revision_tag: tag } = desired.version;
  if (
    healthy !== true ||
    value.name !== serviceName ||
    value.service_generation !== plan.generation ||
    value.database_version !== "1" ||
    !isString(value.service_uid) || !uidPattern.test(value.service_uid) ||
    value.commit_sha !== binding.head_sha ||
    value.image_digest !== binding.image_digest ||
    value.deployment_id !== binding.deployment_id ||
    value.database_branch_id !== binding.database_branch_id ||
    value.branch_tag !== desired.branch.backend_branch_tag ||
    value.database_endpoint !== binding.writer_endpoint ||
    (entry.role === "tasks-worker" && value.callback_origin_digest !== binding.callback_origin_digest) ||
    (plan.history && (
      !routesOnly(service.traffic, desired, serviceName, tag) ||
      !routesOnly(service.trafficStatuses, desired, serviceName, tag)
    ))
  ) return fail(reason);
  const pin = plan.history ? servicePin(value, service) : undefined;
  if (plan.history && !pin) return fail(reason);
  return { value, pin, etag: exactPolicyEtag(policy, bindingsFor(desired, entry)) };
};

/**
 * Whether both regional lists hold exactly the survivors and their
 * revisions: the current ones for the first head; for an update, also every
 * historical head's, each still bound to that head.
 */
const runResourcesHold = ({ desired, accessToken, request }, plan) => plan.history
  ? verifyChangedRevisions({
    desired, accessToken, request, history: plan.history, through: "api", roles: [...plan.serving],
  })
  : verifyRunResources({ desired, accessToken, request }, plan.serving);

/** Only Google's own NOT_FOUND for the exact service counts as gone. */
const requireDeparted = async ({ desired, accessToken, request }, { role }) => {
  if (await observeDrainedService({ desired, role, accessToken, request }) !== undefined) fail(reason);
};

const readItem = async (reader, plan, accounts, listed, { kind, entry, key }) => {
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
  const { value, etag, pin } = await observeSurvivor(reader, plan, entry);
  const row = await readServiceRow({ role: entry.role, desired, accessToken, request, value });
  const runtime = accounts[previewServiceAccounts[entry.role].runtime];
  if (row.key !== key || row.identity.runtimeUniqueId !== runtime?.uniqueId) fail(reason);
  if (plan.history && (row.status !== "updated" || row.hasOld !== false)) fail(reason);
  if (!(await listed())) fail(reason);
  return { key, identity: { generation: row.identity.generation, uid: row.identity.uid, etag, pin } };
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
export const readDeliveryServices = (options, afterStep, expected, accounts) =>
  readServices(options, afterStep, expected, accounts, false);

/**
 * `readDeliveryServices` for a preview a later push updated in place, with
 * a pin for each surviving role. `expected.history` lists the PR's earlier verified
 * heads, oldest first, as `copyRolloutHistory` takes them for the desired
 * head; the rollout's deployment must be none of theirs and its branch and
 * writer theirs. Each surviving service must be at Cloud Run generation
 * `history.length + 1`, request and report only the desired head's tag at
 * 100% and have its settled row `updated` with no `old`; the regional lists
 * must hold exactly what `verifyChangedRevisions` requires of the surviving
 * roles once every role has moved, its revision checks included, even with
 * no role left. Returns `undefined` on any doubt. Never throws.
 * @param {Parameters<typeof readDeliveryServices>[0]} options
 * @param {string | null} afterStep
 * @param {Parameters<typeof readDeliveryServices>[2] & {
 *   history: readonly { head_sha: string, deployment_id: string, image_digest: string, database_branch_id: string,
 *     writer_endpoint: string, callback_origin_digest: string }[] }} expected
 * @param {Parameters<typeof readDeliveryServices>[3]} accounts
 * @returns {Promise<{ identities: Record<string, string>, grants: Record<string, string>,
 *   generations: Record<string, string>, pins: Record<string, {uid:string,createTime:string,generation:string,etag:string}> } | undefined>}
 */
export const readUpdatedDeliveryServices = (options, afterStep, expected, accounts) =>
  readServices(options, afterStep, expected, accounts, true);

const readServices = async (options, afterStep, expected, accounts, updated) => {
  try {
    const reader = serviceReader(options);
    const plan = reader && planOf(reader.desired, afterStep, expected, updated);
    if (!plan || !validAccounts(accounts, plan.accounts)) return undefined;
    const environmentId = reader.desired.environment_id;
    const items = plan.roles.flatMap((entry) => [
      { kind: "service", entry, key: previewStateKey(environmentId, entry.serviceId) },
      { kind: "grant", entry, key: previewStateKey(environmentId, entry.invokerId) },
    ]);
    const listed = once(() => runResourcesHold(reader, plan));
    const present = (item) => item.kind === "service" ? item.entry.service : item.entry.grant;
    const identities = await readStableRows(
      reader, items,
      (item) => readItem(reader, plan, accounts, listed, item),
      (values) => values.every((value, index) => isObject(value) && (value.generation !== undefined) === present(items[index]))
    );
    if (!identities) return undefined;
    const receipt = { identities: {}, grants: {}, generations: {} };
    if (updated) receipt.pins = {};
    items.forEach((item, index) => {
      const identity = identities[index];
      if (!present(item)) return;
      receipt.generations[item.kind === "service" ? item.entry.serviceId : item.entry.invokerId] = identity.generation;
      if (item.kind !== "service") return;
      if (updated) receipt.pins[item.entry.role] = identity.pin;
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
export const verifyLiveDeliveryServices = (options, afterStep, expected, receipt) =>
  verifyLiveServices(options, afterStep, expected, receipt, false);

/**
 * `verifyLiveDeliveryServices` against a receipt from
 * `readUpdatedDeliveryServices` for the same `expected`, under that
 * function's Cloud Run checks. Sends no state or lease request. Returns
 * false on any doubt. Never throws.
 * @param {Parameters<typeof readUpdatedDeliveryServices>[0]} options
 * @param {string | null} afterStep
 * @param {Parameters<typeof readUpdatedDeliveryServices>[2]} expected
 * @param {NonNullable<Awaited<ReturnType<typeof readUpdatedDeliveryServices>>>} receipt
 * @returns {Promise<boolean>}
 */
export const verifyLiveUpdatedDeliveryServices = (options, afterStep, expected, receipt) =>
  verifyLiveServices(options, afterStep, expected, receipt, true);

const verifyLiveServices = async (options, afterStep, expected, receipt, updated) => {
  try {
    const reader = serviceReader(options);
    const plan = reader && planOf(reader.desired, afterStep, expected, updated);
    if (!plan || !validReceipt(receipt, plan.roles)) return false;
    if (updated && (!isObject(receipt.pins) || !hasExactKeys(receipt.pins, [...plan.serving]))) return false;
    const checks = plan.roles.map(async (entry) => {
      if (!entry.service) {
        await requireDeparted(reader, entry);
        return true;
      }
      const { value, etag, pin } = await observeSurvivor(reader, plan, entry);
      return value.service_uid === receipt.identities[entry.serviceId] && etag === receipt.grants[entry.invokerId] &&
        (!updated || isDeepStrictEqual(receipt.pins[entry.role], pin));
    });
    const results = await Promise.allSettled([...checks, runResourcesHold(reader, plan)]);
    return results.every(({ status, value }) => status === "fulfilled" && value === true);
  } catch {
    return false;
  }
};
