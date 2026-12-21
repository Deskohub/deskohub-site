// Synthetic Alchemy state for one PR's foundation grants. Nothing here reaches Google.
//
// Spelled out as the per-PR stack declares them in
// packages/workspace-infrastructure/src/preview/preview-environment-{database,queues}.ts,
// independent of the reader.

const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const tasksAgent = `serviceAccount:service-${projectNumber}@gcp-sa-cloudtasks.iam.gserviceaccount.com`;

/** The foundation grant logical IDs, in the reader's order. */
export const foundationGrantLogicalIds = Object.freeze({
  accessorApi: "PreviewEnvironmentDatabaseSecretAccessorApi",
  accessorWorker: "PreviewEnvironmentDatabaseSecretAccessorWorker",
  settingsApi: "PreviewEnvironmentSettingsSecretAccessorApi",
  settingsWorker: "PreviewEnvironmentSettingsSecretAccessorWorker",
  tokenCreator: "PreviewEnvironmentTasksInvokerTokenCreator",
  actAsApi: "PreviewEnvironmentTasksInvokerActAsApi",
  actAsWorker: "PreviewEnvironmentTasksInvokerActAsWorker",
});

const member = (desired, account) => `serviceAccount:${desired.resources.service_accounts[account]}`;

/**
 * The exact grants, by logical ID, the stack passes as props and the
 * `GCP.IAM.Member` provider records unchanged as attributes. Secret Manager
 * resolves the secret's name with the project number.
 */
const grantsFor = (desired, secretParent) => {
  const secret = `projects/${secretParent}/secrets/${desired.environment_id}-database`;
  const invoker = `projects/${project}/serviceAccounts/${desired.resources.service_accounts["tasks-invoker"]}`;
  const settings = `projects/${secretParent}/secrets/${desired.environment_id}-settings`;
  const accessor = (name, account) => ({
    kind: "secretmanager.secret",
    name,
    role: "roles/secretmanager.secretAccessor",
    member: member(desired, account),
  });
  const actAs = (account) => ({
    kind: "iam.serviceAccount",
    name: invoker,
    role: "roles/iam.serviceAccountUser",
    member: member(desired, account),
  });
  return [
    [foundationGrantLogicalIds.accessorApi, accessor(secret, "api")],
    [foundationGrantLogicalIds.accessorWorker, accessor(secret, "worker")],
    [foundationGrantLogicalIds.settingsApi, accessor(settings, "api")],
    [foundationGrantLogicalIds.settingsWorker, accessor(settings, "worker")],
    [
      foundationGrantLogicalIds.tokenCreator,
      {
        kind: "iam.serviceAccount",
        name: invoker,
        role: "roles/iam.serviceAccountTokenCreator",
        member: tasksAgent,
      },
    ],
    [foundationGrantLogicalIds.actAsApi, actAs("api")],
    [foundationGrantLogicalIds.actAsWorker, actAs("worker")],
  ];
};

/** One settled top-level `GCP.IAM.Member` row, as Alchemy stores it. */
export const memberRow = (logicalId, grant) => ({
  kind: "resource",
  resourceType: "GCP.IAM.Member",
  fqn: logicalId,
  logicalId,
  instanceId: "stub-instance",
  providerVersion: 0,
  status: "created",
  downstream: [],
  bindings: [],
  props: { ...grant },
  attr: { ...grant },
});

/**
 * Every foundation grant's `[logicalId, row]`, fresh, settled and
 * JSON-serializable on every call. `secretParent` picks how the accessor
 * rows name the secret's project: its number, as Secret Manager resolves it,
 * or its ID.
 * @param {ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>} desired
 * @param {{ secretParent?: string }} [options]
 * @returns {Array<[string, ReturnType<typeof memberRow>]>}
 */
export const foundationGrantRows = (desired, { secretParent = projectNumber } = {}) =>
  grantsFor(desired, secretParent).map(([logicalId, grant]) => [logicalId, memberRow(logicalId, grant)]);

export { project as sandboxProject, projectNumber as sandboxProjectNumber };
