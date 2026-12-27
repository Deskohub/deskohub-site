// Withdraws the direct grants that deliver work to one PR's preview, for a
// protected main controller that holds the environment's Alchemy lease.
//
// One invocation touches exactly one canonical resource of the PR and
// empties its whole policy at once:
//
// - `tasks-worker` and `scheduler-worker`: the worker's own invoker's sole
//   `roles/run.invoker` binding on the Cloud Run worker service, as the
//   first service rollout in `preview-initial-service-policy` grants it;
// - `database` and `settings`: the API and worker accessor grants on that secret;
// - `tasks-invoker`: the API and worker `roles/iam.serviceAccountUser`
//   grants and the Cloud Tasks service agent's
//   `roles/iam.serviceAccountTokenCreator` grant on the tasks invoker, as
//   the foundation in `preview-foundation-policy` grants them.
//
// The requests match those first-create policies: Cloud Run and Secret
// Manager policies are read by GET, the IAM service account policy by an
// empty POST, on the global hosts. `revokePreviewIamBinding` holds the
// read, authorize, write and readback rules.

import {
  previewCloudTasksAgent,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
  previewServiceAccounts,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { previewIamPolicyUrls } from "./preview-direct-grant-policy";
import type {
  PreviewIamRevocationBindingsTarget,
  PreviewIamRevocationInput,
} from "./preview-iam-revocation";

/** The resources whose direct grants deliver work to a preview. */
export type PreviewDeliveryTarget =
  | "tasks-worker"
  | "scheduler-worker"
  | "database"
  | "settings"
  | "tasks-invoker";

export interface PreviewDeliveryRevocationInput
  extends PreviewIamRevocationInput {
  readonly target: PreviewDeliveryTarget;
}

const runInvoker = "roles/run.invoker";
const secretAccessor = "roles/secretmanager.secretAccessor";
const serviceAccountUser = "roles/iam.serviceAccountUser";
const tokenCreator = "roles/iam.serviceAccountTokenCreator";

type PreviewResources = ReturnType<typeof previewEnvironmentResources>;

const ownsDeliveryIdentities = (resources: PreviewResources) => {
  const domain = `@${previewSandboxProject}.iam.gserviceaccount.com`;
  const own = `${resources.environment_id}-`;
  const accounts = Object.values(resources.service_accounts);
  const workers = [
    resources.services["tasks-worker"],
    resources.services["scheduler-worker"],
  ];
  return (
    accounts.every(
      (email) => email?.startsWith(own) && email.endsWith(domain)
    ) &&
    new Set(accounts).size === accounts.length &&
    workers.every((id) => id?.startsWith(own)) &&
    new Set(workers).size === workers.length
  );
};

/** The PR's canonical sandbox resources, or undefined for any doubt. */
const resourcesOf = (prNumber: number) => {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  return resources.project === previewSandboxProject &&
    resources.region === previewSandboxRegion &&
    ownsDeliveryIdentities(resources) &&
    previewCloudTasksAgent.startsWith("serviceAccount:service-") &&
    previewCloudTasksAgent.endsWith(
      "@gcp-sa-cloudtasks.iam.gserviceaccount.com"
    )
    ? resources
    : undefined;
};

const member = (email: string) => `serviceAccount:${email}`;

const target = (
  resource: string,
  getMethod: "GET" | "POST",
  bindings: ReadonlyArray<readonly [string, ReadonlyArray<string>]>
): PreviewIamRevocationBindingsTarget => ({
  resource,
  ...previewIamPolicyUrls(resource),
  getMethod,
  bindings: new Map(
    bindings.map(([role, members]) => [role, new Set(members)])
  ),
});

const workerTarget = (
  resources: PreviewResources,
  worker: "tasks-worker" | "scheduler-worker"
) => {
  const invoker =
    resources.service_accounts[previewServiceAccounts[worker].invoker];
  return target(
    `https://run.googleapis.com/v2/projects/${previewSandboxProject}/locations/${previewSandboxRegion}/services/${resources.services[worker]}`,
    "GET",
    [[runInvoker, [member(invoker)]]]
  );
};

const runtimes = (resources: PreviewResources) => [
  member(resources.service_accounts.api),
  member(resources.service_accounts.worker),
];

// Secret Manager names the secret by project number.
const secretTarget = (
  resources: PreviewResources,
  purpose: "database" | "settings"
) =>
  target(
    `https://secretmanager.googleapis.com/v1/projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(resources.environment_id, purpose)}`,
    "GET",
    [[secretAccessor, runtimes(resources)]]
  );

const tasksInvokerTarget = (resources: PreviewResources) =>
  target(
    `https://iam.googleapis.com/v1/projects/${previewSandboxProject}/serviceAccounts/${resources.service_accounts["tasks-invoker"]}`,
    "POST",
    [
      [serviceAccountUser, runtimes(resources)],
      [tokenCreator, [previewCloudTasksAgent]],
    ]
  );

/** The one canonical delivery resource `input` selects, or undefined. */
export const deliveryTarget = ({
  prNumber,
  target: selected,
}: PreviewDeliveryRevocationInput):
  | PreviewIamRevocationBindingsTarget
  | undefined => {
  if (
    previewServiceAccounts["tasks-worker"].invoker !== "tasks-invoker" ||
    previewServiceAccounts["scheduler-worker"].invoker !== "scheduler-invoker"
  ) {
    return undefined;
  }
  const resources = resourcesOf(prNumber);
  if (resources === undefined) return undefined;
  switch (selected) {
    case "tasks-worker":
    case "scheduler-worker":
      return workerTarget(resources, selected);
    case "database":
    case "settings":
      return secretTarget(resources, selected);
    case "tasks-invoker":
      return tasksInvokerTarget(resources);
    default:
      return undefined;
  }
};
