// Withdraws one of the two direct grants that admit one Vercel deployment
// to one PR's preview API, for a protected main controller that holds the
// environment's Alchemy lease.
//
// `frontend` is the deployment principal's `roles/iam.workloadIdentityUser`
// grant on the PR's own frontend invoker. `api` is the frontend invoker's
// `roles/run.invoker` grant on the PR's own Cloud Run API. Each policy must
// hold exactly that one binding; `revokePreviewIamBinding` holds the read,
// authorize, write and readback rules. The requests match those of the
// first service rollout in `preview-initial-service-policy`: the IAM
// service account policy is read by an empty POST, the Cloud Run service
// policy by GET, both on the global hosts with requested version 3.

import {
  previewEnvironmentResources,
  previewFrontendPrincipal,
  previewSandboxProject,
  previewSandboxRegion,
  previewServiceAccounts,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { previewIamPolicyUrls } from "./preview-direct-grant-policy";
import type {
  PreviewIamRevocationInput,
  PreviewIamRevocationTarget,
} from "./preview-iam-revocation";

/** The two grants that admit a deployment: identity, then invocation. */
export type PreviewAdmissionGrant = "frontend" | "api";

export interface PreviewAdmissionRevocationInput
  extends PreviewIamRevocationInput {
  readonly grant: PreviewAdmissionGrant;
  /** The one Vercel deployment whose admission is withdrawn. */
  readonly deploymentId: string;
}

const frontendInvoker = "frontend-invoker";
const workloadIdentityUser = "roles/iam.workloadIdentityUser";
const runInvoker = "roles/run.invoker";

type PreviewResources = ReturnType<typeof previewEnvironmentResources>;

/** True when the PR's names are its own and in the sandbox. */
const isCanonical = (
  resources: PreviewResources,
  account: string,
  service: string
) =>
  resources.project === previewSandboxProject &&
  resources.region === previewSandboxRegion &&
  account.startsWith(`${resources.environment_id}-`) &&
  account.endsWith(`@${previewSandboxProject}.iam.gserviceaccount.com`) &&
  service.startsWith(`${resources.environment_id}-`);

/** The PR's canonical frontend invoker and API, or undefined. */
const admissionResources = (prNumber: number) => {
  if (
    !Number.isSafeInteger(prNumber) ||
    prNumber <= 0 ||
    previewServiceAccounts.api.invoker !== frontendInvoker
  ) {
    return undefined;
  }
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const account = resources.service_accounts[frontendInvoker];
  const service = resources.services.api;
  return isCanonical(resources, account, service)
    ? { account, service }
    : undefined;
};

/** The deployment's principal; throws for a non-canonical deployment ID. */
const principalOf = (deploymentId: string) => {
  const principal = previewFrontendPrincipal(deploymentId);
  return principal.startsWith("principal://") &&
    principal.endsWith(`/subject/${deploymentId}`)
    ? principal
    : undefined;
};

const frontendTarget = (
  account: string,
  principal: string
): PreviewIamRevocationTarget => {
  const resource = `https://iam.googleapis.com/v1/projects/${previewSandboxProject}/serviceAccounts/${account}`;
  return {
    resource,
    ...previewIamPolicyUrls(resource),
    getMethod: "POST",
    role: workloadIdentityUser,
    members: new Set([principal]),
  };
};

const apiTarget = (
  account: string,
  service: string
): PreviewIamRevocationTarget => {
  const resource = `https://run.googleapis.com/v2/projects/${previewSandboxProject}/locations/${previewSandboxRegion}/services/${service}`;
  return {
    resource,
    ...previewIamPolicyUrls(resource),
    getMethod: "GET",
    role: runInvoker,
    members: new Set([`serviceAccount:${account}`]),
  };
};

export const admissionTarget = ({
  prNumber,
  grant,
  deploymentId,
}: PreviewAdmissionRevocationInput) => {
  if (grant !== "frontend" && grant !== "api") return undefined;
  const principal = principalOf(deploymentId);
  const names = admissionResources(prNumber);
  if (principal === undefined || names === undefined) return undefined;
  return grant === "frontend"
    ? frontendTarget(names.account, principal)
    : apiTarget(names.account, names.service);
};
