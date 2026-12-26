// The direct IAM policy writes of one PR's draining foundation, as the
// installed Alchemy `IAM.Member` provider sends them for a first deploy.
//
// The policy only allows the provider's exact getIamPolicy and setIamPolicy
// requests on this PR's own database secret, settings secret and tasks
// invoker, under the shared one-request-at-a-time rules of
// `previewDirectGrantPolicy`.

import {
  previewAccountLogicalIds,
  previewCloudTasksAgent,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewQueueInvokerGrantLogicalIds,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type PreviewDirectGrantTarget,
  type PreviewIamPolicyRequest,
  type PreviewIamPolicyStep,
  previewDirectGrantPolicy,
  previewIamPolicyUrls,
} from "./preview-direct-grant-policy";

/** An IAM policy request exactly as the provider's fetch built it. */
export type PreviewFoundationPolicyRequest = PreviewIamPolicyRequest;

/** What the wrapper may send for one allowed request. */
export type PreviewFoundationPolicyStep = PreviewIamPolicyStep;

/** Final etags once every direct grant read back exactly. */
export interface PreviewFoundationPolicyConfirmation {
  /** The database secret's policy etag. */
  readonly access: string;
  /** The settings secret's policy etag. */
  readonly settingsAccess: string;
  /** The tasks invoker's policy etag. */
  readonly invoker: string;
}

export interface PreviewFoundationPolicy {
  readonly prepare: (
    input: PreviewFoundationPolicyRequest
  ) => PreviewFoundationPolicyStep | undefined;
  readonly confirmed: () => PreviewFoundationPolicyConfirmation | undefined;
}

const secretAccessor = "roles/secretmanager.secretAccessor";
const serviceAccountUser = "roles/iam.serviceAccountUser";
const tokenCreator = "roles/iam.serviceAccountTokenCreator";
const secretPurposes = ["database", "settings"] as const;

type FoundationSecretPurpose = (typeof secretPurposes)[number];

const secretTarget = (
  environmentId: string,
  purpose: FoundationSecretPurpose,
  apiMember: string,
  workerMember: string
): PreviewDirectGrantTarget => {
  const { secret: parentId, accessors } = previewFoundationSecrets[purpose];
  // Secret Manager names the secret by project number.
  const secretUrl = `https://secretmanager.googleapis.com/v1/projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(environmentId, purpose)}`;
  return {
    parentId,
    ...previewIamPolicyUrls(secretUrl),
    getMethod: "GET",
    grants: [
      {
        logicalId: accessors.api,
        role: secretAccessor,
        member: apiMember,
      },
      {
        logicalId: accessors.worker,
        role: secretAccessor,
        member: workerMember,
      },
    ],
  };
};

/** The canonical targets of one PR's draining foundation. */
const foundationTargets = (
  prNumber: number
): ReadonlyArray<PreviewDirectGrantTarget> => {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid preview PR number");
  }
  const declaredPurposes = Object.keys(previewFoundationSecrets);
  if (
    declaredPurposes.length !== secretPurposes.length ||
    !secretPurposes.every(
      (purpose, index) => declaredPurposes[index] === purpose
    )
  ) {
    throw new Error("The preview secret contract does not match");
  }
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const domain = `@${previewSandboxProject}.iam.gserviceaccount.com`;
  const { api, worker, "tasks-invoker": invoker } = resources.service_accounts;
  const emails = [api, worker, invoker];
  if (
    !emails.every((email) => email?.endsWith(domain)) ||
    new Set(emails).size !== emails.length ||
    !previewCloudTasksAgent.startsWith("serviceAccount:service-")
  ) {
    throw new Error("The preview account contract does not match");
  }
  const apiMember = `serviceAccount:${api}`;
  const workerMember = `serviceAccount:${worker}`;

  const account = `https://iam.googleapis.com/v1/projects/${previewSandboxProject}/serviceAccounts/${invoker}`;
  return [
    ...secretPurposes.map((purpose) =>
      secretTarget(resources.environment_id, purpose, apiMember, workerMember)
    ),
    {
      parentId: previewAccountLogicalIds["tasks-invoker"],
      ...previewIamPolicyUrls(account),
      getMethod: "POST",
      grants: [
        {
          logicalId: previewQueueInvokerGrantLogicalIds.actAs.api,
          role: serviceAccountUser,
          member: apiMember,
        },
        {
          logicalId: previewQueueInvokerGrantLogicalIds.actAs.worker,
          role: serviceAccountUser,
          member: workerMember,
        },
        {
          logicalId: previewQueueInvokerGrantLogicalIds.tokenCreator,
          role: tokenCreator,
          member: previewCloudTasksAgent,
        },
      ],
    },
  ];
};

/**
 * A new stateful policy for one PR's first foundation deploy. Throws for an
 * invalid PR.
 */
export const previewFoundationPolicy = (
  prNumber: number
): PreviewFoundationPolicy => {
  const policy = previewDirectGrantPolicy(foundationTargets(prNumber));
  return {
    prepare: policy.prepare,
    confirmed: () => {
      const [access, settingsAccess, invoker] = policy.confirmed() ?? [];
      return access === undefined ||
        settingsAccess === undefined ||
        invoker === undefined
        ? undefined
        : { access, settingsAccess, invoker };
    },
  };
};
