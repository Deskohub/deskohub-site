// Guarded deletion of one drained Cloud Run service of a Workspace preview.
//
// `readDrainedPreviewService` reads one role's own service in the fixed
// sandbox project and region, by the name the canonical desired environment
// derives, under every check `cloud-run-inventory.mjs` applies: PR-owned,
// private, at its first and only generation, serving one healthy tagged
// revision of the desired head with its actual runtime account and pinned
// secret references, bound to the first database secret version. Its direct
// policy must hold no binding at all and carry a canonical etag. It returns
// the exact evidence a caller pins, or `undefined`.
//
// `deleteDrainedPreviewService` deletes that service only when the evidence
// still matches, the caller's `authorize()` answers exactly `true`, and a
// second read finds the same service, revision and policy. It sends one
// DELETE pinned to the service etag (Cloud Run v2 services.delete accepts
// `etag` and returns a long-running operation), then bounded GETs of that
// one operation, then requires Google's own NOT_FOUND for the service.
//
// Neither reads Alchemy state, lists resources, touches another role's
// service, writes IAM, retries or follows a redirect. Neither throws, and
// no URL, payload or provider message leaves this module.
//
// Live parity gates, pinned here from the published contract and the local
// run_v2 schema but not yet observed live: the service and revision etag
// spelling, the operation name shape, the operation `metadata` and done
// `response` being a `google.cloud.run.v2.Service` with the service's full
// name, and deletion completing within the poll budget.
import { isDeepStrictEqual } from "node:util";
import { emptyPolicyEtag } from "./iam-policy.mjs";
import {
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeDrainedService, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { sandboxRunRegion as region } from "./cloud-run-resources.mjs";
import { accessTokenPattern, copyDataFields, isObject, isUtcTimestamp } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { readProviderJson, readResource } from "./provider-read.mjs";

const runApi = "https://run.googleapis.com/v2";
const reason = "service-deletion-unverified";
const serviceType = "type.googleapis.com/google.cloud.run.v2.Service";

/** At most this many operation reads, this far apart, after the DELETE. */
export const deletionPollBudget = Object.freeze({ reads: 10, intervalMs: 3_000 });

export const drainedServiceKeys = Object.freeze([
  "uid", "etag", "createTime", "policyEtag", "commitSha", "imageDigest", "deploymentId", "branchId",
  "databaseEndpoint",
]);

const readerKeys = ["desired", "role", "accessToken", "request"];
const deleteKeys = [...readerKeys, "service", "authorize"];
const uidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Cloud Run documents an opaque fingerprint. Accept printable ASCII only.
const resourceEtagPattern = /^[\x21-\x7e]{1,256}$/;
const serviceIdPattern = /^[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?$/;
const scope = `projects/(?:${project}|${projectNumber})/locations/${region}`;
const operationPattern = new RegExp(`^${scope}/operations/[A-Za-z0-9_-]{1,128}$`);
const operationKeys = new Set(["name", "metadata", "done", "response", "error"]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The validated, canonical scope of one role's service, or undefined. */
const scopeOf = (options) => {
  if (!options) return;
  const { desired, role, accessToken, request } = options;
  if (typeof role !== "string" || !previewServiceRoles.includes(role)) return;
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return;
  if (typeof request !== "function") return;
  const canonical = canonicalDesired(desired);
  if (!canonical || canonical.resources.project !== project || canonical.resources.region !== region) return;
  const id = canonical.resources.services[role];
  const ids = previewServiceRoles.map((each) => canonical.resources.services[each]);
  if (typeof id !== "string" || !serviceIdPattern.test(id) || ids.filter((each) => each === id).length !== 1) return;
  return {
    desired: canonical, role, accessToken, request, id,
    name: `projects/${project}/locations/${region}/services/${id}`,
  };
};

/**
 * Everything a guarded delete compares: the evidence a caller pins, and the
 * service, revision and policy behind it. Undefined on any doubt, absence
 * included.
 */
const readSnapshot = async (target) => {
  try {
    const observed = await observeDrainedService(target);
    if (!observed) return;
    const { value, healthy, service, revision, policy } = observed;
    const serviceEtag = service.etag;
    const { desired } = target;
    const policyEtag = emptyPolicyEtag(policy, reason);
    if (
      healthy !== true || !policyEtag ||
      value.name !== target.id ||
      value.service_generation !== "1" ||
      value.database_version !== "1" ||
      value.commit_sha !== desired.version.head_sha ||
      value.branch_tag !== desired.branch.backend_branch_tag ||
      typeof value.service_uid !== "string" || !uidPattern.test(value.service_uid) ||
      !isUtcTimestamp(value.service_create_time, { fractionalSeconds: true }) ||
      typeof serviceEtag !== "string" || !resourceEtagPattern.test(serviceEtag) ||
      typeof revision.uid !== "string" || !uidPattern.test(revision.uid) ||
      typeof revision.etag !== "string" || !resourceEtagPattern.test(revision.etag)
    ) return;
    const evidence = {
      uid: value.service_uid,
      etag: serviceEtag,
      createTime: value.service_create_time,
      policyEtag,
      commitSha: value.commit_sha,
      imageDigest: value.image_digest,
      deploymentId: value.deployment_id,
      branchId: value.database_branch_id,
      databaseEndpoint: value.database_endpoint,
    };
    // Compare the complete resources again, not only what the caller pins.
    return { evidence, value, service, revision, policy };
  } catch {
    return;
  }
};

/**
 * Reads one role's drained preview service. Returns its exact evidence, or
 * `undefined` on any doubt: input other than exactly these options, a
 * non-canonical environment, an absent, foreign, public, unhealthy, untagged
 * or reconfigured service, a generation or database secret version other
 * than the first, any direct binding or a non-canonical policy etag. Never
 * throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   role: "api" | "tasks-worker" | "scheduler-worker",
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<{ uid: string, etag: string, createTime: string, policyEtag: string, commitSha: string,
 *   imageDigest: string, deploymentId: string, branchId: string, databaseEndpoint: string } | undefined>}
 */
export const readDrainedPreviewService = async (options) => {
  try {
    const target = scopeOf(copyDataFields(options, readerKeys));
    if (target) return (await readSnapshot(target))?.evidence;
  } catch {
    return undefined;
  }
};

/** The service as an operation names it: by project ID or number. */
const namesService = (name, target) =>
  typeof name === "string" &&
  (name === target.name || name === `projects/${projectNumber}/locations/${region}/services/${target.id}`);

const describesService = (resource, target, uid) =>
  isObject(resource) &&
  resource["@type"] === serviceType &&
  namesService(resource.name, target) &&
  (resource.uid === undefined || resource.uid === uid);

/**
 * Whether the body is this delete's operation, with no error. Returns
 * `done`, `pending` or undefined. A done delete must report the service.
 */
const operationState = (body, target, uid, name) => {
  if (
    !isObject(body) ||
    !Object.keys(body).every((key) => operationKeys.has(key)) ||
    typeof body.name !== "string" || !operationPattern.test(body.name) ||
    (name !== undefined && body.name !== name) ||
    body.error !== undefined ||
    (body.done !== undefined && typeof body.done !== "boolean") ||
    !describesService(body.metadata, target, uid)
  ) return;
  if (body.done !== true) return body.response === undefined ? "pending" : undefined;
  return describesService(body.response, target, uid) ? "done" : undefined;
};

const readOperation = async (target, name, uid) => {
  const { status, body } = await readProviderJson(
    target.request, target.accessToken, `${runApi}/${name}`, { reason }
  );
  return status === 200 ? operationState(body, target, uid, name) : undefined;
};

/** One DELETE pinned to the evidence's etag, then its own operation only. */
const deleteService = async (target, evidence, pause) => {
  const query = new URLSearchParams({ etag: evidence.etag });
  const { status, body } = await readProviderJson(
    target.request, target.accessToken, `${runApi}/${target.name}?${query}`, { method: "DELETE", reason }
  );
  if (status !== 200) return false;
  let state = operationState(body, target, evidence.uid);
  const { name } = body;
  for (let reads = 0; state === "pending" && reads < deletionPollBudget.reads; reads += 1) {
    await pause(deletionPollBudget.intervalMs);
    state = await readOperation(target, name, evidence.uid);
  }
  if (state !== "done") return false;
  // Only Google's own NOT_FOUND for the exact service confirms the delete.
  const readback = await readResource(target.request, target.accessToken, `${runApi}/${target.name}`, { reason });
  return readback === undefined;
};

const validEvidence = (service) =>
  service !== undefined &&
  drainedServiceKeys.every((key) => typeof service[key] === "string");

/**
 * Deletes one role's drained preview service. `service` must equal what
 * `readDrainedPreviewService` returns now; then `authorize()` must resolve
 * to exactly `true`; then a fresh read must find the same service,
 * revision and policy. Sends one DELETE pinned to the service etag, reads
 * only the returned operation, at most `deletionPollBudget.reads` times,
 * and requires Google's NOT_FOUND for the service afterwards. Returns true
 * only when the deletion is confirmed, false on any doubt, refusal,
 * conflict or failure. Never throws.
 *
 * `wait`, when given, replaces the pause between operation reads.
 * @param {Parameters<typeof readDrainedPreviewService>[0] & {
 *   service: Awaited<ReturnType<typeof readDrainedPreviewService>>,
 *   authorize: () => boolean | Promise<boolean>,
 *   wait?: (ms: number) => Promise<void>,
 * }} options
 * @returns {Promise<boolean>}
 */
export const deleteDrainedPreviewService = async (options) => {
  try {
    const keys = isObject(options) && Object.hasOwn(options, "wait") ? [...deleteKeys, "wait"] : deleteKeys;
    const copy = copyDataFields(options, keys);
    if (!copy) return false;
    const target = scopeOf(copy);
    const { authorize } = copy;
    const service = copyDataFields(copy.service, drainedServiceKeys);
    const pause = keys.length > deleteKeys.length ? copy.wait : wait;
    if (!target || typeof authorize !== "function" || typeof pause !== "function" || !validEvidence(service)) {
      return false;
    }
    const before = await readSnapshot(target);
    if (!before || !isDeepStrictEqual(before.evidence, service)) return false;
    if (await authorize() !== true) return false;
    const after = await readSnapshot(target);
    if (!after || !isDeepStrictEqual(after, before)) return false;
    return await deleteService(target, after.evidence, pause);
  } catch {
    return false;
  }
};
