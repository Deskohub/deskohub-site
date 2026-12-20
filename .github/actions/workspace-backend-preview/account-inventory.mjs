// Read-only service account identities of one PR's on-demand preview.
//
// `readPreviewAccountIdentities` is a reuse gate: it answers only whether
// every account the per-PR stack declares is the stage's own, settled and
// live, and if so which state generation and Google `uniqueId` each holds.
// It never reports absence. A missing row or account, like any other doubt,
// returns `undefined`.
//
// Service accounts carry no labels, so ownership comes from the PR's own
// Alchemy state, as for queues: each account's row sits at the top level of
// the stack under its exact logical ID, settled and never adopted, with
// exactly the props the declaration passes and attributes naming the
// canonical account. The live account, read by its exact email, must keep
// the recorded `uniqueId`, its canonical name and project, stay enabled,
// and carry exactly the ownership marker Alchemy stamps for that stage and
// logical ID. A recreated account of the same email has another `uniqueId`
// and fails.
//
// The stage's deploy lease is checked before and after the reads, and every
// row listing is read again at the end, so a deploy that moved the state
// meanwhile reads as doubt. Nothing is written. Redirects are refused, and
// no provider message, name or payload leaves this module.
import {
  previewAccountLogicalIds,
  previewEnvironmentState,
  previewSandboxProject as project,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accountUniqueIdPattern, fail, hasExactKeys, isObject, isString } from "./inventory-evidence.mjs";
import { checkResourceRow, listGeneration, noGrants, previewStageReader, previewStateKey, readObject, readStableRoleIdentities } from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";

const iamApi = "https://iam.googleapis.com/v1";
const resourceType = "GCP.IAM.ServiceAccount";
const roles = Object.freeze(Object.keys(previewAccountLogicalIds));
const attrKeys = new Set([
  "name",
  "project",
  "accountId",
  "email",
  "uniqueId",
  "oauth2ClientId",
  "displayName",
  "description",
  "disabled",
  "iamGrants",
]);

/** The state object that holds one role's account row. */
export const previewAccountStateKey = (environmentId, role) =>
  previewStateKey(environmentId, previewAccountLogicalIds[role]);

// Canonical stack, stage and logical IDs already fit the provider's label
// alphabet and length limit. Only the case changes in the ownership marker.
const ownershipMarker = (stage, logicalId) =>
  `[alchemy alchemy-stack=${previewEnvironmentState.stack.toLowerCase()} alchemy-stage=${stage} alchemy-id=${logicalId.toLowerCase()}]`;

/** The row's props and attributes describe exactly the canonical, ungranted account. */
const checkAccountRow = (row, { accountId, email }) => {
  const { props, attr } = row;
  if (!hasExactKeys(props, ["project", "accountId"]) || props.project !== project || props.accountId !== accountId) {
    return fail("state-foreign");
  }
  if (!Object.keys(attr).every((key) => attrKeys.has(key))) return fail("state-foreign");
  if (
    attr.name !== `projects/${project}/serviceAccounts/${email}` ||
    attr.project !== project ||
    attr.accountId !== accountId ||
    attr.email !== email ||
    typeof attr.uniqueId !== "string" ||
    !accountUniqueIdPattern.test(attr.uniqueId) ||
    !(attr.oauth2ClientId === undefined || isString(attr.oauth2ClientId)) ||
    (attr.displayName !== undefined && attr.displayName !== "") ||
    attr.description !== undefined ||
    (attr.disabled !== undefined && attr.disabled !== false)
  ) {
    return fail("state-foreign");
  }
  if (!noGrants(attr.iamGrants) || !noGrants(row.bindings)) return fail("state-foreign");
  return attr.uniqueId;
};

/** The live account is the recorded one, canonical, owned and enabled. */
const checkLiveAccount = (account, { email, uniqueId, marker }) => {
  if (
    !isObject(account) ||
    account.name !== `projects/${project}/serviceAccounts/${email}` ||
    account.projectId !== project ||
    account.email !== email ||
    account.uniqueId !== uniqueId ||
    account.description !== marker ||
    (account.disabled !== undefined && account.disabled !== false)
  ) {
    return fail("account-foreign");
  }
};

// The same identity check runs under the initial service deploy's lease,
// where the prior settled receipt supplies each account's pinned unique ID.
export const verifyLiveAccount = async ({ desired, request, accessToken }, role, uniqueId) => {
  const { state } = desired.resources;
  const logicalId = previewAccountLogicalIds[role];
  const email = desired.resources.service_accounts[role];
  const account = await readResource(
    request,
    accessToken,
    `${iamApi}/projects/${project}/serviceAccounts/${encodeURIComponent(email)}`,
    { reason: "account-unreadable" }
  );
  if (account === undefined) return fail("account-missing");
  checkLiveAccount(account, { email, uniqueId, marker: ownershipMarker(state.stage, logicalId) });
};

// One role's settled row and live identity, for `readStableRows`.
export const readAccountRow = async ({ role, desired, accessToken, request }) => {
  const { state } = desired.resources;
  const logicalId = previewAccountLogicalIds[role];
  const email = desired.resources.service_accounts[role];
  const accountId = email.slice(0, email.indexOf("@"));
  const key = previewAccountStateKey(desired.environment_id, role);

  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return fail("state-missing");
  const row = await readObject(request, accessToken, state.bucket, key, generation);
  checkResourceRow(row, { logicalId, resourceType });
  const uniqueId = checkAccountRow(row, { accountId, email });

  await verifyLiveAccount({ desired, request, accessToken }, role, uniqueId);
  return { key, identity: { generation, uniqueId } };
};

async function inspectAccounts(options, held) {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    const accounts = reader.desired.resources.service_accounts;
    if (Object.keys(accounts).sort().join() !== [...roles].sort().join()) return undefined;
    return await readStableRoleIdentities(reader, roles, readAccountRow, (account) => account.uniqueId, { held });
  } catch {
    return undefined;
  }
}

/**
 * Reads the PR's own service accounts for reuse. Returns, for every role,
 * the generation of its state row and its live `uniqueId`, only when all of
 * them are proven the stage's own, settled, enabled and unchanged across the
 * reads. Returns `undefined` on any doubt, including any missing account.
 * Never throws and never writes.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<Record<keyof typeof previewAccountLogicalIds, { generation: string, uniqueId: string }> | undefined>}
 */
export const readPreviewAccountIdentities = (options) => inspectAccounts(options, false);

// This check only corroborates a live holder. Each writer must still
// establish its own authority under that same environment lease.
export const heldPreviewAccountIdentities = (options) => inspectAccounts(options, true);
