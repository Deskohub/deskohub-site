// The direct IAM policy writes of one PR's first service rollout, as the
// installed Alchemy `IAM.Member` provider sends them: each Cloud Run
// service's sole `roles/run.invoker` grant and the checked Vercel
// deployment's Workload Identity grant on the PR's frontend invoker.
//
// The policy only allows the provider's exact getIamPolicy and setIamPolicy
// requests on these four resources, under the shared one-request-at-a-time
// rules of `previewDirectGrantPolicy`. Cloud Run policies go to the global
// `run.googleapis.com` host, as the provider sends them by default; a
// regional host is refused.

import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewFrontendGrantLogicalId,
  previewFrontendPrincipal,
  previewSandboxProject,
  previewSandboxRegion,
  previewServiceAccounts,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type PreviewDirectGrantTarget,
  type PreviewIamPolicyRequest,
  type PreviewIamPolicyStep,
  previewDirectGrantPolicy,
  previewIamPolicyUrls,
} from "./preview-direct-grant-policy";
import { previewRoles } from "./preview-services";

/** The deploy whose first service rollout the policy allows. */
export interface PreviewInitialServicePolicyInput {
  readonly prNumber: number;
  /** The one Vercel deployment that may act as the frontend invoker. */
  readonly deploymentId: string;
}

/**
 * Final policy etags by grant logical ID, once every grant read back
 * exactly. Each etag is its resource's policy etag after its one grant.
 */
export type PreviewInitialServicePolicyConfirmation = Readonly<
  Record<string, string>
>;

export interface PreviewInitialServicePolicy {
  readonly invokerEtag: (serviceId: string) => string | undefined;
  readonly prepare: (
    input: PreviewIamPolicyRequest
  ) => PreviewIamPolicyStep | undefined;
  readonly confirmed: () => PreviewInitialServicePolicyConfirmation | undefined;
}

const runInvoker = "roles/run.invoker";
const workloadIdentityUser = "roles/iam.workloadIdentityUser";

const checkResourceNames = (
  resources: ReturnType<typeof previewEnvironmentResources>
) => {
  const domain = `@${previewSandboxProject}.iam.gserviceaccount.com`;
  const emails = Object.values(resources.service_accounts);
  const services = previewRoles.map((role) => resources.services[role]);
  if (
    resources.project !== previewSandboxProject ||
    resources.region !== previewSandboxRegion ||
    !emails.every((email) => email?.endsWith(domain)) ||
    new Set(emails).size !== emails.length ||
    !services.every((id) => id?.startsWith(`${resources.environment_id}-`)) ||
    new Set(services).size !== services.length
  ) {
    throw new Error("The preview service contract does not match");
  }
};

/**
 * The canonical targets of one PR's first service rollout, in policy order:
 * each service's invoker grant, then the frontend Workload Identity grant.
 * Each target holds exactly one grant. Throws for an invalid PR or
 * deployment ID.
 */
export const previewInitialServiceTargets = ({
  prNumber,
  deploymentId,
}: PreviewInitialServicePolicyInput): ReadonlyArray<PreviewDirectGrantTarget> => {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid preview PR number");
  }
  // Throws for anything but one canonical deployment ID.
  const frontendPrincipal = previewFrontendPrincipal(deploymentId);
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  checkResourceNames(resources);
  if (
    !frontendPrincipal.startsWith("principal://") ||
    !frontendPrincipal.endsWith(`/subject/${deploymentId}`)
  ) {
    throw new Error("The preview deployment does not match");
  }

  const location = `projects/${previewSandboxProject}/locations/${previewSandboxRegion}`;
  const frontendInvoker = resources.service_accounts["frontend-invoker"];
  return [
    ...previewRoles.map(
      (role): PreviewDirectGrantTarget => ({
        parentId: previewServiceLogicalIds[role],
        ...previewIamPolicyUrls(
          `https://run.googleapis.com/v2/${location}/services/${resources.services[role]}`
        ),
        getMethod: "GET",
        grants: [
          {
            logicalId: previewServiceInvokerLogicalIds[role],
            role: runInvoker,
            member: `serviceAccount:${resources.service_accounts[previewServiceAccounts[role].invoker]}`,
          },
        ],
      })
    ),
    {
      parentId: previewAccountLogicalIds["frontend-invoker"],
      ...previewIamPolicyUrls(
        `https://iam.googleapis.com/v1/projects/${previewSandboxProject}/serviceAccounts/${frontendInvoker}`
      ),
      getMethod: "POST",
      grants: [
        {
          logicalId: previewFrontendGrantLogicalId,
          role: workloadIdentityUser,
          member: frontendPrincipal,
        },
      ],
    },
  ];
};

/**
 * A new stateful policy for one PR's first service rollout by one Vercel
 * deployment. Throws for an invalid PR or deployment ID.
 */
export const previewInitialServicePolicy = (
  input: PreviewInitialServicePolicyInput
): PreviewInitialServicePolicy => {
  const targets = previewInitialServiceTargets(input);
  const policy = previewDirectGrantPolicy(targets);
  return {
    prepare: policy.prepare,
    invokerEtag: policy.settledEtag,
    confirmed: () => {
      const etags = policy.confirmed();
      if (etags === undefined) return undefined;
      // Each target holds exactly one grant.
      return Object.freeze(
        Object.fromEntries(
          targets.map((target, index) => [
            target.grants[0]?.logicalId,
            etags[index],
          ])
        )
      );
    },
  };
};
