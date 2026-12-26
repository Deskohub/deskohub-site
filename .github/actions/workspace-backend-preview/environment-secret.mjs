import { deploymentReaderRows, readStableReaders } from "./deployment-reader-state.mjs";
// Prove one declared, top-level regional secret against its Alchemy row.
// The PR database, application settings and each deployment record have
// separate names and logical IDs. These checks never access version payloads.
import {
  previewFoundationSecrets,
  previewRecordStack,
  previewEnvironmentSecretId,
  previewEnvironmentState,
  previewSandboxProject as project,
  sandboxSecretIdFromName,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { etagPattern, isOnlyReplica, isSecretCreateTime } from "./secret-version.mjs";
import { copyDataFields, sameDistinctValues, fail, hasExactKeys, isEmptyRecord, isObject, isString } from "./inventory-evidence.mjs";
import { checkLease, checkResourceRow, generationPattern, listGeneration, previewStageReader, previewStateKey, previewStackKey, readObject, requireSameLease } from "./preview-state.mjs";
import { emptyPolicyEtag, checkPolicyEnvelope, policyEtag } from "./iam-policy.mjs";
import { readResource } from "./provider-read.mjs";

const region = "europe-west1";
const secretApi = "https://secretmanager.googleapis.com/v1";
const resourceType = "GCP.SecretManager.Secret";

// Attributes the provider records for a secret without expiry, rotation,
// topics, aliases, annotations, user labels or a destroy delay. Unset
// optional attributes are `undefined` and vanish from the JSON row.
const attrKeys = [
  "name",
  "secretId",
  "project",
  "labels",
  "annotations",
  "replication",
  "createTime",
  "etag",
  "topics",
  "versionAliases",
];
// Fields Secret Manager returns for such a secret. Anything else is doubt.
const liveKeys = ["name", "replication", "createTime", "labels", "etag"];

/** The state object that holds the database secret row. */
export const previewDatabaseSecretStateKey = (environmentId) => previewStateKey(environmentId, previewFoundationSecrets.database.secret);

// Canonical stack, stage and logical ID already fit the label alphabet and
// length limit. Only the case changes.
const ownershipLabels = (stack, stage, logicalId) => ({
  "alchemy-stack": stack.toLowerCase(),
  "alchemy-stage": stage,
  "alchemy-id": logicalId.toLowerCase(),
});

/** The row's props and attributes describe exactly the declared secret. */
export const checkSecretRow = (row, { secretId }) => {
  const { props, attr } = row;
  if (
    !hasExactKeys(props, ["secretId", "replication"]) ||
    props.secretId !== secretId ||
    !isOnlyReplica(props.replication, region)
  ) {
    return fail("state-foreign");
  }
  if (
    !hasExactKeys(attr, attrKeys) ||
    sandboxSecretIdFromName(attr.name) !== secretId ||
    attr.secretId !== secretId ||
    attr.project !== project ||
    !isEmptyRecord(attr.labels) ||
    !isEmptyRecord(attr.annotations) ||
    !isEmptyRecord(attr.versionAliases) ||
    !Array.isArray(attr.topics) ||
    attr.topics.length !== 0 ||
    !isOnlyReplica(attr.replication, region) ||
    !isSecretCreateTime(attr.createTime) ||
    !isString(attr.etag) ||
    !etagPattern.test(attr.etag)
  ) {
    return fail("state-foreign");
  }
  const noBindings = row.bindings === undefined || (Array.isArray(row.bindings) && row.bindings.length === 0);
  if (!noBindings) return fail("state-foreign");
  return { name: attr.name, createTime: attr.createTime, etag: attr.etag };
};

/** The live secret is the recorded one, owned and set up as declared. */
const checkLiveSecret = (secret, recorded, labels) => {
  if (
    !isObject(secret) ||
    !hasExactKeys(secret, liveKeys) ||
    secret.name !== recorded.name ||
    secret.createTime !== recorded.createTime ||
    secret.etag !== recorded.etag ||
    !isOnlyReplica(secret.replication, region) ||
    !isObject(secret.labels) ||
    !hasExactKeys(secret.labels, Object.keys(labels)) ||
    !Object.entries(labels).every(([key, value]) => secret.labels[key] === value)
  ) {
    return fail("secret-foreign");
  }
};

// A recorded state row also pins the spelling of the parent. During an
// apply the receipt holds its creation time and etag, and the live name
// must belong to this same sandbox secret under the project ID or number.
const foundationContainer = (desired, purpose) => ({
  stack: previewEnvironmentState.stack,
  secretId: previewEnvironmentSecretId(desired.environment_id, purpose),
  logicalId: previewFoundationSecrets[purpose].secret,
});

const checkSecret = async ({ desired, request, accessToken }, { secretId, logicalId, stack }, recorded) => {
  const { state } = desired.resources;
  const secret = await readResource(
    request,
    accessToken,
    `${secretApi}/projects/${project}/secrets/${encodeURIComponent(secretId)}`,
    { reason: "secret-unreadable" }
  );
  if (secret === undefined) return fail("secret-missing");
  if (sandboxSecretIdFromName(secret.name) !== secretId) return fail("secret-foreign");
  checkLiveSecret(secret, { name: secret.name, ...recorded }, ownershipLabels(stack, state.stage, logicalId));
};

export const verifyLiveDatabaseSecret = (reader, recorded) =>
  checkSecret(reader, foundationContainer(reader.desired, "database"), recorded);

export const verifyLiveSettingsSecret = (reader, recorded) =>
  checkSecret(reader, foundationContainer(reader.desired, "settings"), recorded);

const readSecret = async (reader, container, marked = false) => {
  const { desired, accessToken, request } = reader;
  const { secretId, logicalId } = container;
  const { state } = desired.resources;
  const key = previewStackKey(container.stack, desired.environment_id, logicalId);
  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return fail("state-missing");
  const row = await readObject(request, accessToken, state.bucket, key, generation);
  if (marked && (row.status !== "deleting" || !Array.isArray(row.downstream) || row.downstream.length !== 0)) {
    return fail("state-changing");
  }
  checkResourceRow(marked ? { ...row, status: "created" } : row, { logicalId, resourceType });
  const recorded = checkSecretRow(row, { secretId });

  await checkSecret(reader, container, recorded);
  let policy;
  if (container.access) {
    if (row.status !== "created" || !sameDistinctValues(row.downstream, container.access.children)) return fail("state-foreign");
    policy = await readDeploymentPolicy(reader, container);
  }

  if ((await listGeneration(request, accessToken, state.bucket, key)) !== generation) {
    return fail("state-changing");
  }
  return Object.freeze({ generation, createTime: recorded.createTime, etag: recorded.etag, ...policy });
};

/**
 * Reads one of the PR's foundation secret containers for reuse. Returns the
 * generation of its state row and the live secret's creation time and etag,
 * only when the secret matches the settled state, is set up as
 * declared and unchanged across the reads. Returns `undefined` on any doubt,
 * including a missing secret. Never throws, never writes and never reads a
 * secret version or payload.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<{ generation: string, createTime: string, etag: string } | undefined>}
 */
const readFoundationContainer = async (options, purpose) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    const scope = { ...reader, state: reader.desired.resources.state };
    await checkLease(scope);
    const secret = await readSecret(reader, foundationContainer(reader.desired, purpose));
    await checkLease(scope);
    return secret;
  } catch {
    return undefined;
  }
};

export const readPreviewDatabaseSecret = (options) => readFoundationContainer(options, "database");
export const readPreviewSettingsSecret = (options) => readFoundationContainer(options, "settings");

// The idle reader above must never accept a marker. A single removal can
// instead check the marked leaf on both sides of its authorization, under
// the same lease. This returns no payload or lease contents.
const markedFoundationContainer = async (reader, purpose) => {
  const held = await requireSameLease({ ...reader, state: reader.desired.resources.state });
  return async () => {
    const secret = await readSecret(reader, foundationContainer(reader.desired, purpose), true);
    await held();
    return secret;
  };
};

export const markedDatabaseSecret = (reader) => markedFoundationContainer(reader, "database");
export const markedSettingsSecret = (reader) => markedFoundationContainer(reader, "settings");

// A retired deployment's secret has no reader grant left: its row lists no
// dependent and none of its reader keys exists. Read the marked leaf with
// every reader key pinned absent on both sides, under one record stack lease
// whose holder must stay the same across every call of the returned check.
export const markedDeploymentSecret = async (reader, deploymentId) => {
  const record = deploymentReaderRows(reader.desired, deploymentId, "empty");
  if (!record || record.children.length !== 0 || record.rows.some(({ required }) => required)) {
    return fail("contract-invalid");
  }
  const container = { stack: previewRecordStack, secretId: record.secretId, logicalId: record.logicalId };
  const held = await requireSameLease({ ...reader, state: reader.desired.resources.state, stack: previewRecordStack });
  return async () => {
    let secret;
    const readers = await readStableReaders(reader, record.rows, true, async () => {
      secret = await readSecret(reader, container, true);
      return true;
    });
    if (!readers || !secret || Object.keys(readers).length !== 0) return fail("state-changing");
    await held();
    return secret;
  };
};

const deploymentFields = ["desired", "phase", "deploymentId", "accessToken", "request"];

// Only a deployment principal has a direct read grant. The API invoker
// account is deliberately absent. IAM order does not affect the proof.
function deploymentContainer({ desired }, deploymentId, phase) {
  const record = deploymentReaderRows(desired, deploymentId, phase);
  if (!record) return;
  const { secretId, logicalId, rows, children } = record;
  const members = rows.filter(row => row.required).map(row => row.grants[0].member);
  return { stack: previewRecordStack, secretId, logicalId, rows, access: { children, members } };
}

async function readDeploymentPolicy({ request, accessToken }, { secretId, access }) {
  const reason = "secret-grants-foreign";
  const policy = await readResource(request, accessToken,
    `${secretApi}/projects/${project}/secrets/${encodeURIComponent(secretId)}:getIamPolicy?options.requestedPolicyVersion=3`,
    { reason });
  if (!access.members.length) return { policyEtag: emptyPolicyEtag(policy, reason) };
  checkPolicyEnvelope(policy, reason);
  if (policy.version === 0 || policy.bindings?.length !== 1) return fail(reason);
  const [binding] = policy.bindings;
  if (!isObject(binding) || !hasExactKeys(binding, ["role", "members"]) ||
      binding.role !== "roles/secretmanager.secretAccessor" ||
      !sameDistinctValues(binding.members, access.members)) return fail(reason);
  return { policyEtag: policyEtag(policy.etag, reason) };
}

async function deploymentSecret(input, held) {
  try {
    const copy = copyDataFields(input, deploymentFields);
    const reader = copy && previewStageReader(copy);
    if (!reader) return;
    const container = deploymentContainer(reader, copy.deploymentId, copy.phase);
    if (!container) return;
    let evidence;
    const grants = await readStableReaders(reader, container.rows, held, async () => {
      evidence = await readSecret(reader, container);
      return !!evidence;
    });
    if (grants && evidence) return Object.freeze({ ...evidence, grants: Object.freeze(grants) });
  } catch {
    return undefined;
  }
}

// The lease reader checks continuity. Only the stage store can establish that
// the executing run itself owns the lease before it permits a write.
// Only corroborates the immutable metadata. During a reader policy write
// neither the old nor the new set of edges is necessarily settled.
// The service grants arrive one at a time. While the record lease is held,
// compare the provider's pinned readback with a new, independent read.
// Membership can only be a subset of this deployment’s service readers.
export async function verifyLiveDeploymentContainer(reader, deploymentId, {createTime,etag}, previous) {
  const container = deploymentContainer(reader,deploymentId,"services");
  if (!container || !previous) return false;
  const {grants} = previous;
  const held = container.rows.filter(row => row.required && grants.includes(row.logicalId));
  if (!sameDistinctValues(grants,held.map(row=>row.logicalId))) return false;
  await checkSecret(reader,container,{createTime,etag});
  const members = held.map(row=>row.grants[0].member);
  const current = await readDeploymentPolicy(reader, {secretId:container.secretId,access:{members}});
  return current.policyEtag === previous.etag;
}

// A removal step marks its rows before any provider change. Until then the
// live secret keeps its metadata and the phase's exact readers, at the policy
// etag observed before the step.
export async function verifyLiveDeploymentAccess(reader, deploymentId, phase, { createTime, etag, policyEtag }) {
  const container = deploymentContainer(reader, deploymentId, phase);
  if (!container) return false;
  await checkSecret(reader, container, { createTime, etag });
  const current = await readDeploymentPolicy(reader, container);
  return current.policyEtag === policyEtag;
}

export const readPreviewDeploymentSecret = (input) => deploymentSecret(input, false);
export const heldPreviewDeploymentSecret = (input) => deploymentSecret(input, true);

const originalFields = ["desired", "deploymentId", "generation", "createTime", "etag", "accessToken", "request"];

/**
 * Whether the record stack's row for this PR's deployment secret held, at
 * exactly `generation`, the original empty container: created without
 * adoption, readers, dependents or bindings, and with the given creation
 * time and etag. The generation may be noncurrent, since granting readers
 * later rewrites the row. Sends one GET for that generation's media and
 * nothing else: no listing, lease, live secret, policy or version. This is
 * historical evidence only. It establishes no lease and grants no
 * permission. Returns `false` on any doubt, including an unavailable
 * version. Never throws or logs.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   deploymentId: string,
 *   generation: string,
 *   createTime: string,
 *   etag: string,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} input
 * @returns {Promise<boolean>}
 */
export async function verifyOriginalDeploymentContainer(input) {
  try {
    const copy = copyDataFields(input, originalFields);
    if (!copy) return false;
    const { generation, createTime, etag } = copy;
    if (
      !isString(generation) || !generationPattern.test(generation) ||
      !isSecretCreateTime(createTime) || !isString(etag) || !etagPattern.test(etag)
    ) return false;
    const reader = previewStageReader(copy);
    if (!reader) return false;
    const container = deploymentContainer(reader, copy.deploymentId, "empty");
    if (!container || container.access.children.length !== 0) return false;
    const { desired, request, accessToken } = reader;
    const key = previewStackKey(container.stack, desired.environment_id, container.logicalId);
    const row = await readObject(request, accessToken, desired.resources.state.bucket, key, generation, { historical: true });
    checkResourceRow(row, { logicalId: container.logicalId, resourceType });
    if (row.status !== "created" || !Array.isArray(row.downstream) || row.downstream.length !== 0) return false;
    const recorded = checkSecretRow(row, container);
    return recorded.createTime === createTime && recorded.etag === etag;
  } catch {
    return false;
  }
}
