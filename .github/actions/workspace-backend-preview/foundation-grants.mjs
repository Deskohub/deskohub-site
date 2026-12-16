// Read-only Alchemy state of one PR's foundation grants.
//
// `readFoundationGrantState` reads the per-PR stage's `GCP.IAM.Member` rows
// for the grants the stack keeps in both queue modes: the api and worker
// accessors on the PR's database secret, the Cloud Tasks agent's token
// creator grant on the tasks invoker and the api and worker act-as grants on
// the tasks invoker. It returns each row's stable GCS generation by logical
// ID, or `undefined` on any doubt. Every row is required.
//
// Each row must sit at the top level of the stack under its exact logical
// ID, settled and without adoption markers, with no bindings, and with
// exactly the props the declaration passes and the attributes the provider
// records for them. The accessor grants name the PR's own secret, by project
// ID or number as the provider resolves it, and both name it alike.
//
// The stage's deploy lease is checked before and after the reads, and every
// key is listed again at the end, so a deploy that moved the state meanwhile
// reads as doubt. It reads only state metadata through the injected
// transport: no live policy, secret, version or payload. It never writes and
// no provider message or payload leaves it.
import {
  previewCloudTasksAgent,
  previewDatabaseSecretLogicalIds,
  previewEnvironmentSecretId,
  previewQueueInvokerGrantLogicalIds,
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { fail } from "./inventory-evidence.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";

const runtimes = ["api", "worker"];
const runtimeMember = (desired, runtime) => `serviceAccount:${desired.resources.service_accounts[runtime]}`;

/** The secret names the provider may resolve for the PR's database secret. */
const secretNames = (desired) => {
  const secretId = previewEnvironmentSecretId(desired.environment_id, "database");
  return [projectNumber, project].map((parent) => `projects/${parent}/secrets/${secretId}`);
};

/**
 * The five foundation grants in a fixed order: logical ID, and every exact
 * grant its row may hold.
 */
const foundationGrants = (desired) => {
  const invoker = `projects/${project}/serviceAccounts/${desired.resources.service_accounts["tasks-invoker"]}`;
  return [
    ...runtimes.map((runtime) => ({
      logicalId: previewDatabaseSecretLogicalIds.accessors[runtime],
      grants: secretNames(desired).map((name) => ({
        kind: "secretmanager.secret",
        name,
        role: "roles/secretmanager.secretAccessor",
        member: runtimeMember(desired, runtime),
      })),
    })),
    {
      logicalId: previewQueueInvokerGrantLogicalIds.tokenCreator,
      grants: [{
        kind: "iam.serviceAccount",
        name: invoker,
        role: "roles/iam.serviceAccountTokenCreator",
        member: previewCloudTasksAgent,
      }],
    },
    ...runtimes.map((runtime) => ({
      logicalId: previewQueueInvokerGrantLogicalIds.actAs[runtime],
      grants: [{
        kind: "iam.serviceAccount",
        name: invoker,
        role: "roles/iam.serviceAccountUser",
        member: runtimeMember(desired, runtime),
      }],
    })),
  ];
};

const readGrants = async (reader) => {
  const { desired } = reader;
  const rows = foundationGrants(desired).map((row) => ({
    ...row,
    key: previewStateKey(desired.environment_id, row.logicalId),
  }));
  if (new Set(rows.map(({ key }) => key)).size !== rows.length) return fail("contract-invalid");

  const accessors = new Set(runtimes.map((runtime) => previewDatabaseSecretLogicalIds.accessors[runtime]));
  const identities = await readStableRows(
    reader, rows,
    (row) => readMemberRow(reader, row),
    // One secret output feeds both accessor grants, so they name it alike.
    (values) => values.every(Boolean) &&
      new Set(values.filter((_, index) => accessors.has(rows[index].logicalId)).map(({ name }) => name)).size === 1
  );
  if (!identities) return undefined;
  return Object.fromEntries(rows.map(({ logicalId }, index) => [logicalId, identities[index].generation]));
};

/**
 * Reads the stage rows of the PR's foundation grants. Returns a plain object
 * from each of the five canonical logical IDs to its row's GCS generation, a
 * decimal string. Returns `undefined` on any doubt: invalid input, a busy or
 * migrated lease, a row that is missing, unsettled, adopted, bound or not
 * exactly the canonical grant, or state that moved during the reads. Never
 * throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<Record<string, string> | undefined>}
 */
export const readFoundationGrantState = async (options) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    return await readGrants(reader);
  } catch {
    return undefined;
  }
};
