import { previewAccountLogicalIds } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const project = "deskohub-workspace-sandbox";
const stack = "DeskohubWorkspacePreviewEnvironment";
export const principalIndex = (desired, role) =>
  Number(desired.resources.pr_number) * 10 + Object.keys(previewAccountLogicalIds).indexOf(role);
const uniqueIdFor = (index) => `10000000000000000000${index + 1}`;
const accountName = (email) => `projects/${project}/serviceAccounts/${email}`;
const markerFor = (desired, role) =>
  `[alchemy alchemy-stack=${stack.toLowerCase()} alchemy-stage=${desired.environment_id} alchemy-id=${previewAccountLogicalIds[role].toLowerCase()}]`;

/** The Alchemy row the per-PR stack writes for one account. */
const rowFor = (desired, role, index) => {
  const email = desired.resources.service_accounts[role];
  return {
    kind: "resource",
    resourceType: "GCP.IAM.ServiceAccount",
    fqn: previewAccountLogicalIds[role],
    logicalId: previewAccountLogicalIds[role],
    instanceId: "stub-instance",
    providerVersion: 1,
    status: "created",
    downstream: [],
    bindings: [],
    props: { project, accountId: email.split("@")[0] },
    attr: {
      name: accountName(email),
      project,
      accountId: email.split("@")[0],
      email,
      uniqueId: uniqueIdFor(index),
      oauth2ClientId: uniqueIdFor(index),
    },
  };
};

const accountFor = (desired, role, index) => {
  const email = desired.resources.service_accounts[role];
  return {
    name: accountName(email),
    projectId: project,
    uniqueId: uniqueIdFor(index),
    email,
    etag: "MDEwMjE5MjA=",
    description: markerFor(desired, role),
    oauth2ClientId: uniqueIdFor(index),
  };
};

export { accountFor, accountName, project, rowFor, stack, uniqueIdFor };
