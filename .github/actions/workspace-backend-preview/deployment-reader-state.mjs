// Read-only Alchemy state of the reader grants on one deployment's runtime
// secret.
//
// packages/workspace-infrastructure/src/preview/preview-deployment-secret.ts
// declares, per phase, top-level `GCP.IAM.Member` rows on that secret alone:
// `empty` none, `services` the API and worker runtime accounts, and
// `frontend` also the deployment's own federated principal. The frontend
// grant reads both runtime grants, so each runtime row lists the frontend row
// as its only dependent and the frontend row has none.
//
// Every one of the three reader keys is inspected: a granted row must be
// settled, unadopted, unbound and hold exactly the accessor grant as props
// and attributes, and a reader the phase does not grant must be absent. All
// grants name the same secret, by the sandbox's project ID or number. Each
// key is listed again after the reads, so a row that moved, appeared or
// vanished meanwhile reads as doubt.
//
// `readDeploymentReaderState` requires no lease held on the stage, before
// and after. `heldDeploymentReaderState` requires the same existing held
// lease instead. Only the Alchemy store can establish that its holder is the
// executing run. The secret, its policy and the live provider are the
// caller's to check. Both only send GETs to the state bucket through the
// injected transport, never write, never log, never throw and return
// `undefined` on any doubt.
import {
  previewRecordPlan,
  previewRecordStack,
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { copyDataFields, fail } from "./inventory-evidence.mjs";
import {
  listGeneration,
  previewStageReader,
  previewRecordStateKey,
  readStableRows,
} from "./preview-state.mjs";

const inputFields = ["desired", "deploymentId", "phase", "accessToken", "request"];
const readers = ["api", "worker", "frontend"];
const accessorRole = "roles/secretmanager.secretAccessor";

// Each reader key with whether the phase grants it, the exact grants it may
// hold under either spelling of the sandbox, and its declared dependents.
export const deploymentReaderRows = (desired, deploymentId, phase) => {
  const plan = previewRecordPlan(desired.resources.pr_number, [{ deploymentId, phase }]);
  if (plan.resources.environment_id !== desired.environment_id) return;
  const [{ identity, readers: granted, dependents }] = plan.records;
  const { secretId, principal, logicalIds } = identity;
  const members = {
    api: `serviceAccount:${desired.resources.service_accounts.api}`,
    worker: `serviceAccount:${desired.resources.service_accounts.worker}`,
    frontend: principal,
  };
  const rows = readers.map((reader) => ({
    logicalId: logicalIds[reader],
    key: previewRecordStateKey(desired.environment_id, logicalIds[reader]),
    required: granted.includes(reader),
    grants: [projectNumber, project].map((parent) => ({
      kind: "secretmanager.secret",
      name: `projects/${parent}/secrets/${secretId}`,
      role: accessorRole,
      member: members[reader],
    })),
    downstream: dependents[logicalIds[reader]] ?? [],
  }));
  if (new Set(rows.map(({ key }) => key)).size !== rows.length) return fail("contract-invalid");
  return { rows, secretId, logicalId: logicalIds.secret, children: dependents[logicalIds.secret] };
};

// A reader the phase does not grant is only listed: any row there is doubt.
const readReader = async (reader, row) => {
  const { desired, request, accessToken } = reader;
  const { bucket } = desired.resources.state;
  if (!row.required) {
    if ((await listGeneration(request, accessToken, bucket, row.key)) !== undefined) return fail("state-foreign");
    return { key: row.key, identity: undefined };
  }
  return readMemberRow(reader, row);
};

// When the caller also verifies the secret and its direct policy, require
// these same reader generations on both sides of that provider observation.
export const readStableReaders = async (reader, rows, held, observe) => {
  const identities = await readStableRows(reader, rows, row => readReader(reader, row), values =>
    rows.every(({ required }, index) => (values[index] !== undefined) === required) &&
    new Set(values.filter(Boolean).map(({ name }) => name)).size <= 1,
    { held, observe, stack: previewRecordStack });
  if (!identities) return;
  return Object.fromEntries(
    rows.flatMap(({ logicalId }, index) => (identities[index] ? [[logicalId, identities[index].generation]] : []))
  );
};

async function deploymentReaderState(input, held) {
  try {
    const copy = copyDataFields(input, inputFields);
    const reader = copy && previewStageReader(copy);
    if (!reader) return undefined;
    const record = deploymentReaderRows(reader.desired, copy.deploymentId, copy.phase);
    if (!record) return undefined;
    return await readStableReaders(reader, record.rows, held);
  } catch {
    return undefined;
  }
}

/**
 * Reads the reader grant rows of one deployment's runtime secret while no
 * lease is held on the stage. Returns a plain object from the logical ID of
 * each reader the phase grants to its row's GCS generation, `{}` for the
 * `empty` phase, or `undefined` on any doubt. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   deploymentId: string,
 *   phase: "empty" | "services" | "frontend",
 *   accessToken: string,
 *   request: typeof fetch,
 * }} input
 * @returns {Promise<Record<string, string> | undefined>}
 */
export const readDeploymentReaderState = (input) => deploymentReaderState(input, false);

/**
 * The same reads under the existing held lease, which must keep its holder
 * throughout.
 * @param {Parameters<typeof readDeploymentReaderState>[0]} input
 * @returns {Promise<Record<string, string> | undefined>}
 */
export const heldDeploymentReaderState = (input) => deploymentReaderState(input, true);
