// Read-only proof that Alchemy marked exactly one removal step of a
// deployment record in the PR's record stack, before any provider delete.
//
// `previewRecordRemoval` derives the step from this one deployment at the
// phase it leaves. The record's grant retirement store
// (`preview-record-retirement-state.ts`) first writes each retained parent
// once without the retired edges, then each retired row once as `deleting`,
// otherwise identical to its `created` receipt; the provider delete follows
// (`preview-member-retirement.ts`). So while markers stand:
//
// - `frontend`: the frontend grant is marked; the secret and both runtime
//   readers stand `created` without their edge to it.
// - `services`: the API and worker grants are marked; the secret stands
//   `created` with no dependents, and no frontend grant exists.
// - `container`: the empty secret is marked and no reader key exists.
//
// Every marker must sit at a generation other than the one observed before
// the step. Each row this record declares is read under the same held record
// stack lease and listed again after the live secret's metadata and direct
// policy still showed the step's exact starting readers at the policy etag
// observed before it. A neighboring record and the lease holder's identity
// are the controller's and the guarded state store's to verify. Only GETs
// on the record stage, the secret's metadata and its policy are sent: never
// a version, payload, approval or environment stack row, and nothing is
// written or logged.
import { types } from "node:util";
import { previewRecordRemoval, previewRecordStack } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { etagPattern, isSecretCreateTime } from "./database-version.mjs";
import { deploymentReaderRows } from "./deployment-reader-state.mjs";
import { checkSecretRow, markedDeploymentSecret, verifyLiveDeploymentAccess } from "./environment-secret.mjs";
import { matchesGrant } from "./iam-member-state.mjs";
import { copyDataFields, evidenceDigest, fail, isObject, isString, sameDistinctValues } from "./inventory-evidence.mjs";
import {
  generationPattern,
  listGeneration,
  previewRecordStateKey,
  previewStageReader,
  readObject,
  readStableRows,
} from "./preview-state.mjs";

const inputFields = ["desired", "deploymentId", "remove", "secret", "accessToken", "request"];
const secretFields = ["generation", "createTime", "etag", "policyEtag", "grants"];
/** The phase each step leaves, as `previewRecordRemoval` takes it. */
const phases = Object.freeze({ frontend: "frontend", services: "services", container: "empty" });

// Fields an Alchemy resource row may carry while settled or marked. Any
// other field, such as `old` or an adoption marker, is doubt.
const rowFields = new Set([
  "kind", "resourceType", "namespace", "fqn", "logicalId", "instanceId", "providerVersion",
  "status", "downstream", "bindings", "props", "attr", "removalPolicy", "providerMode",
]);

/** Only plain data: no proxy or getter can answer differently later. */
const copyPlain = (value, names) => (types.isProxy(value) ? undefined : copyDataFields(value, names));
const isGeneration = (value) => isString(value) && generationPattern.test(value);

/** The `readPreviewDeploymentSecret` evidence before the step, copied once. */
const copyEvidence = (secret, readers) => {
  const copy = copyPlain(secret, secretFields);
  if (!copy) return;
  const { generation, createTime, etag, policyEtag } = copy;
  const grants = copyPlain(copy.grants, readers);
  if (!isGeneration(generation) || !isSecretCreateTime(createTime) || !isString(etag) || !etagPattern.test(etag) ||
      typeof policyEtag !== "string" || !isIamPolicyEtag(policyEtag) ||
      !grants || !Object.values(grants).every(isGeneration)) return;
  return Object.freeze({ generation, createTime, etag, policyEtag, grants: Object.freeze(grants) });
};

/** One settled or marked resource row of this record, exactly. */
const checkRow = (row, { logicalId, resourceType, status, downstream }) => {
  if (
    !isObject(row) || !Object.keys(row).every((field) => rowFields.has(field)) ||
    (row.kind !== undefined && row.kind !== "resource") ||
    (row.namespace !== undefined && row.namespace !== null) ||
    (row.providerMode !== undefined && row.providerMode !== "live") ||
    row.resourceType !== resourceType || row.logicalId !== logicalId || row.fqn !== logicalId ||
    !isString(row.instanceId) || !Number.isSafeInteger(row.providerVersion) ||
    row.status !== status || !sameDistinctValues(row.downstream, downstream) ||
    !Array.isArray(row.bindings) || row.bindings.length !== 0 ||
    // The store retires only rows Alchemy may destroy.
    (status === "deleting" ? row.removalPolicy !== "destroy" : row.removalPolicy !== undefined && row.removalPolicy !== "destroy") ||
    !isObject(row.props) || !isObject(row.attr)
  ) return fail("state-foreign");
};

// Each of this record's rows before the step, with the status and edges it
// must show once Alchemy marked the step, and the generation it must keep
// (retained, unchanged), leave (marked or rewritten) or never have (absent).
const stepRows = (desired, deploymentId, remove) => {
  const phase = phases[remove];
  const { before, after, retired } = previewRecordRemoval(desired.resources.pr_number, [{ deploymentId, phase }], remove);
  if (before.resources.environment_id !== desired.environment_id) return;
  const record = deploymentReaderRows(desired, deploymentId, phase);
  if (!record) return;
  const [{ identity, dependents }] = before.records;
  const kept = after.records[0]?.dependents ?? {};
  const retiring = new Set(retired);
  const expectations = (logicalId) => {
    const marked = retiring.has(logicalId);
    const edges = marked ? [] : kept[logicalId];
    if (!marked && !Array.isArray(edges)) return fail("contract-invalid");
    return { marked, status: marked ? "deleting" : "created", downstream: edges,
      moved: marked || !sameDistinctValues(dependents[logicalId], edges) };
  };
  const secret = {
    logicalId: identity.logicalIds.secret,
    key: previewRecordStateKey(desired.environment_id, identity.logicalIds.secret),
    resourceType: "GCP.SecretManager.Secret",
    secretId: identity.secretId,
    required: true,
    ...expectations(identity.logicalIds.secret),
  };
  const readers = record.rows.map((row) => ({
    ...row,
    resourceType: "GCP.IAM.Member",
    ...(row.required ? expectations(row.logicalId) : {}),
  }));
  const readerIds = readers.filter(({ required }) => required).map(({ logicalId }) => logicalId);
  if (record.secretId !== identity.secretId || record.logicalId !== secret.logicalId ||
      !sameDistinctValues([secret, ...readers].filter(({ marked }) => marked).map(({ logicalId }) => logicalId), retired)) {
    return fail("contract-invalid");
  }
  return { phase, retired, secret, readers, readerIds };
};

const snapshot = (input) => {
  const copy = copyPlain(input, inputFields);
  if (!copy || typeof copy.deploymentId !== "string" || typeof copy.remove !== "string" ||
      !Object.hasOwn(phases, copy.remove)) return;
  const reader = previewStageReader(copy);
  if (!reader) return;
  const step = stepRows(reader.desired, copy.deploymentId, copy.remove);
  const evidence = step && copyEvidence(copy.secret, step.readerIds);
  if (!evidence) return;
  return { reader, deploymentId: copy.deploymentId, remove: copy.remove, step, evidence };
};

/** One row at its listed generation, judged against the step; `{ key, identity }`. */
const readStepRow = async ({ desired, request, accessToken }, row, prior, evidence) => {
  const { bucket } = desired.resources.state;
  const generation = await listGeneration(request, accessToken, bucket, row.key);
  if (!row.required) {
    if (generation !== undefined) return fail("state-foreign");
    return { key: row.key, identity: undefined };
  }
  if (generation === undefined) return fail("state-missing");
  // Cloud Storage generations identify versions without ordering them.
  if ((generation !== prior) !== row.moved) return fail("state-changing");
  const value = await readObject(request, accessToken, bucket, row.key, generation);
  checkRow(value, row);
  let name;
  if (row.resourceType === "GCP.IAM.Member") {
    const match = row.grants.find((grant) => matchesGrant(value.props, grant) && matchesGrant(value.attr, grant));
    if (!match) return fail("state-foreign");
    name = match.name;
  } else {
    const recorded = checkSecretRow(value, row);
    if (recorded.createTime !== evidence.createTime || recorded.etag !== evidence.etag) return fail("state-foreign");
    name = recorded.name;
  }
  return { key: row.key, identity: { generation, name, row: value } };
};

const markedGrants = async ({ reader, deploymentId, step, evidence }) => {
  const rows = [step.secret, ...step.readers];
  const priors = [evidence.generation, ...step.readers.map(({ logicalId }) => evidence.grants[logicalId])];
  const identities = await readStableRows(
    reader,
    rows,
    (row) => readStepRow(reader, row, priors[rows.indexOf(row)], evidence),
    (values) => rows.every(({ required }, index) => (values[index] !== undefined) === required) &&
      new Set(values.slice(1).filter(Boolean).map(({ name }) => name)).size <= 1,
    {
      held: true,
      stack: previewRecordStack,
      observe: () => verifyLiveDeploymentAccess(reader, deploymentId, step.phase, evidence),
    }
  );
  if (!identities) return;
  return rows.flatMap(({ logicalId, marked }, index) =>
    marked ? [[logicalId, identities[index].generation, identities[index].row]] : []);
};

// The empty container's marker check pins every reader key absent and the
// same held lease on both sides. Between two such checks, read the marker at
// its generation and the live, still empty policy.
const markedContainer = async ({ reader, deploymentId, step, evidence }) => {
  const check = await markedDeploymentSecret(reader, deploymentId);
  const first = await check();
  if (first.generation === evidence.generation || first.createTime !== evidence.createTime ||
      first.etag !== evidence.etag) return;
  const { desired, request, accessToken } = reader;
  const value = await readObject(request, accessToken, desired.resources.state.bucket, step.secret.key, first.generation);
  checkRow(value, step.secret);
  const recorded = checkSecretRow(value, step.secret);
  if (recorded.createTime !== evidence.createTime || recorded.etag !== evidence.etag) return;
  if (!await verifyLiveDeploymentAccess(reader, deploymentId, step.phase, evidence)) return;
  const second = await check();
  if (second.generation !== first.generation || second.createTime !== first.createTime || second.etag !== first.etag) return;
  return [[step.secret.logicalId, first.generation, value]];
};

/**
 * The Alchemy markers of one removal step of a deployment's record, while
 * the step's provider changes have not begun. `remove` is `frontend`,
 * `services` or `container`, and `secret` exactly what
 * `readPreviewDeploymentSecret` returned for this deployment at the phase
 * the step leaves. Returns a frozen object from each retired logical ID to
 * the frozen `{ generation, digest }` of its `deleting` row, the digest
 * being `evidenceDigest` of the row, or `undefined` on any doubt. Copies
 * the whole input before its first request. Requires an existing record
 * stack lease whose holder stays the same throughout; only the state store
 * can establish that the holder is the executing run. Never throws, writes
 * or logs.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   deploymentId: string,
 *   remove: "frontend" | "services" | "container",
 *   secret: { generation: string, createTime: string, etag: string, policyEtag: string, grants: Record<string, string> },
 *   accessToken: string,
 *   request: typeof fetch,
 * }} input
 * @returns {Promise<Readonly<Record<string, Readonly<{ generation: string, digest: string }>>> | undefined>}
 */
export async function readRetiringRecordMarkers(input) {
  try {
    const plan = snapshot(input);
    if (!plan) return undefined;
    const markers = await (plan.remove === "container" ? markedContainer : markedGrants)(plan);
    if (!markers || !sameDistinctValues(markers.map(([logicalId]) => logicalId), plan.step.retired)) return undefined;
    const found = new Map(markers.map(([logicalId, generation, row]) => [logicalId, { generation, row }]));
    return Object.freeze(Object.fromEntries(plan.step.retired.map((logicalId) => {
      const { generation, row } = found.get(logicalId);
      return [logicalId, Object.freeze({ generation, digest: evidenceDigest(row) })];
    })));
  } catch {
    return undefined;
  }
}
