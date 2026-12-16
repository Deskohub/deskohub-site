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
import { accessTokenPattern, fail, hasExactKeys, isEmptyRecord, isObject, isString } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { checkLease, checkResourceRow, listGeneration, previewStateKey, readObject } from "./preview-state.mjs";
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

const validInputs = ({ desired, accessToken, request, now }) => {
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    canonical.resources.project !== project ||
    canonical.resources.region !== region ||
    canonical.resources.state.bucket !== previewEnvironmentState.bucket ||
    canonical.resources.state.stack !== previewEnvironmentState.stack ||
    canonical.resources.state.stage !== canonical.environment_id ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function" ||
    typeof now !== "function"
  ) {
    return undefined;
  }
  return canonical;
};

const readSecret = async ({ desired, accessToken, request, now }) => {
  const { state } = desired.resources;
  const secretId = previewEnvironmentSecretId(desired.environment_id, "database");
  const key = previewDatabaseSecretStateKey(desired.environment_id);
  await checkLease({ request, accessToken, state, now });

  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return fail("state-missing");
  const row = await readObject(request, accessToken, state.bucket, key, generation);
  checkResourceRow(row, { logicalId, resourceType });
  const recorded = checkSecretRow(row, { secretId });

  const secret = await readResource(
    request,
    accessToken,
    `${secretApi}/projects/${project}/secrets/${encodeURIComponent(secretId)}`,
    { reason: "secret-unreadable" }
  );
  if (secret === undefined) return fail("secret-missing");
  checkLiveSecret(secret, recorded, ownershipLabels(state.stage));

  if ((await listGeneration(request, accessToken, state.bucket, key)) !== generation) {
    return fail("state-changing");
  }
  await checkLease({ request, accessToken, state, now });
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
    const { desired, accessToken, request, now = Date.now } = options ?? {};
    const canonical = validInputs({ desired, accessToken, request, now });
    if (!canonical) return undefined;
    return await readSecret({ desired: canonical, accessToken, request, now });
  } catch {
    return undefined;
  }
};
