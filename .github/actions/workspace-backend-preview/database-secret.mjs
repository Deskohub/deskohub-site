// Read-only metadata of one PR's database secret container.
//
// `readPreviewDatabaseSecret` is a reuse gate: it answers only whether the
// PR's own `<environment ID>-database` secret is the stage's own, settled
// and unchanged, and if so which state generation, creation time and etag
// it holds. It never reports absence. A missing row or secret, like any
// other doubt, returns `undefined`.
//
// Check agreement with the PR's recorded Alchemy state: the secret's row sits at
// the top level of the stack under its exact logical ID, settled and without
// adoption markers, with exactly the props the declaration passes and the attributes
// the provider records for them. The live secret, read with one metadata GET
// by its exact name, must keep the recorded name, creation time and etag,
// replicate by user-managed replication to the environment's region alone,
// carry exactly the ownership labels Alchemy stamps for that stage and
// logical ID, and set nothing else: no expiry, rotation, topics, aliases,
// annotations, destroy delay or customer-managed encryption. A recreated secret of the same
// ID has another creation time and fails.
//
// The stage's deploy lease is checked before and after the reads, and the
// row listing is read again at the end, so a deploy that moved the state
// meanwhile reads as doubt. It never reads a version or a payload, never
// writes, refuses redirects, and no provider message, name or payload
// leaves this module.
import {
  previewDatabaseSecretLogicalIds,
  previewEnvironmentSecretId,
  previewEnvironmentState,
  previewSandboxProject as project,
  sandboxSecretIdFromName,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { etagPattern, isOnlyReplica, isSecretCreateTime } from "./database-version.mjs";
import { fail, hasExactKeys, isEmptyRecord, isObject, isString } from "./inventory-evidence.mjs";
import { checkLease, checkResourceRow, listGeneration, previewStageReader, previewStateKey, readObject, requireSameLease } from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";

const region = "europe-west1";
const secretApi = "https://secretmanager.googleapis.com/v1";
const resourceType = "GCP.SecretManager.Secret";
const logicalId = previewDatabaseSecretLogicalIds.secret;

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
export const previewDatabaseSecretStateKey = (environmentId) => previewStateKey(environmentId, logicalId);

// Canonical stack, stage and logical ID already fit the label alphabet and
// length limit. Only the case changes.
const ownershipLabels = (stage) => ({
  "alchemy-stack": previewEnvironmentState.stack.toLowerCase(),
  "alchemy-stage": stage,
  "alchemy-id": logicalId.toLowerCase(),
});

/** The row's props and attributes describe exactly the declared secret. */
const checkSecretRow = (row, { secretId }) => {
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
export const verifyLiveDatabaseSecret = async ({ desired, request, accessToken }, recorded) => {
  const { state } = desired.resources;
  const secretId = previewEnvironmentSecretId(desired.environment_id, "database");
  const secret = await readResource(
    request,
    accessToken,
    `${secretApi}/projects/${project}/secrets/${encodeURIComponent(secretId)}`,
    { reason: "secret-unreadable" }
  );
  if (secret === undefined) return fail("secret-missing");
  if (sandboxSecretIdFromName(secret.name) !== secretId) return fail("secret-foreign");
  checkLiveSecret(secret, { name: secret.name, ...recorded }, ownershipLabels(state.stage));
};

const readSecret = async ({ desired, accessToken, request }, marked = false) => {
  const { state } = desired.resources;
  const secretId = previewEnvironmentSecretId(desired.environment_id, "database");
  const key = previewDatabaseSecretStateKey(desired.environment_id);

  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return fail("state-missing");
  const row = await readObject(request, accessToken, state.bucket, key, generation);
  if (marked && (row.status !== "deleting" || !Array.isArray(row.downstream) || row.downstream.length !== 0)) {
    return fail("state-changing");
  }
  checkResourceRow(marked ? { ...row, status: "created" } : row, { logicalId, resourceType });
  const recorded = checkSecretRow(row, { secretId });

  await verifyLiveDatabaseSecret({ desired, request, accessToken }, recorded);

  if ((await listGeneration(request, accessToken, state.bucket, key)) !== generation) {
    return fail("state-changing");
  }
  return { generation, createTime: recorded.createTime, etag: recorded.etag };
};

/**
 * Reads the PR's own database secret container for reuse. Returns the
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
export const readPreviewDatabaseSecret = async (options) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    const scope = { ...reader, state: reader.desired.resources.state };
    await checkLease(scope);
    const secret = await readSecret(reader);
    await checkLease(scope);
    return secret;
  } catch {
    return undefined;
  }
};

// The idle reader above must never accept a marker. A single removal can
// instead check the marked leaf on both sides of its authorization, under
// the same lease. This returns no payload or lease contents.
export const markedDatabaseSecret = async (reader) => {
  const held = await requireSameLease({ ...reader, state: reader.desired.resources.state });
  return async () => {
    const secret = await readSecret(reader, true);
    await held();
    return secret;
  };
};
