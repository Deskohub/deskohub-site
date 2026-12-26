// Read-only Alchemy state of one PR's foundation grants.
//
// `readFoundationGrantState` reads the per-PR stage's `GCP.IAM.Member` rows
// for the grants the stack keeps in both queue modes: the api and worker
// accessors on the PR's database and settings secrets, the Cloud Tasks agent's token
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
  previewDeliveryGrantProps,
  previewFoundationSecrets,
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { fail } from "./inventory-evidence.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";


// Each foundation grant row's logical ID and every exact grant it may hold.
export const foundationGrants = ({ resources }) => {
  const numbered = previewDeliveryGrantProps(resources, projectNumber);
  const named = new Map(previewDeliveryGrantProps(resources, project).map(({ logicalId, props }) => [logicalId, props]));
  return numbered.map(({ logicalId, props }) => ({
    logicalId,
    grants: props.kind === "secretmanager.secret" ? [props, named.get(logicalId)] : [props],
  }));
};

const readGrants = async (reader) => {
  const { desired } = reader;
  const rows = foundationGrants(desired).map((row) => ({
    ...row,
    key: previewStateKey(desired.environment_id, row.logicalId),
  }));
  if (new Set(rows.map(({ key }) => key)).size !== rows.length) return fail("contract-invalid");

  const positions = new Map(rows.map(({ logicalId }, index) => [logicalId, index]));
  const identities = await readStableRows(
    reader, rows,
    (row) => readMemberRow(reader, row),
    // Both grants for a given secret come from the same Alchemy output.
    (values) => values.every(Boolean) && Object.values(previewFoundationSecrets).every(({ accessors }) => {
      const api = values[positions.get(accessors.api)];
      const worker = values[positions.get(accessors.worker)];
      return !!api && !!worker && api.name === worker.name;
    })
  );
  if (!identities) return undefined;
  return Object.fromEntries(rows.map(({ logicalId }, index) => [logicalId, identities[index].generation]));
};

/**
 * Reads the stage rows of the PR's foundation grants. Returns a plain object
 * from each canonical logical ID to its row's GCS generation, a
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
