// Withdraws direct access to one Vercel deployment's runtime secret in a
// PR's record stack, for a protected main controller that holds the record
// stack's Alchemy lease.
//
// The secret and its readers are exactly those `previewRecordPlan` derives
// and `declarePreviewDeploymentSecrets` grants: `roles/secretmanager.
// secretAccessor` for the PR's API and worker runtimes at `services`, and
// also for the deployment's federated principal at `frontend`. One
// invocation steps the secret's policy down one phase in one write:
//
// - `frontend`: from the runtimes and the principal to the runtimes alone;
// - `services`: from the runtimes alone to an empty policy.
//
// Secret Manager policies are read by GET on the global host, with the
// secret named by the sandbox project number. `revokePreviewIamBinding`
// holds the read, authorize, write and readback rules.

import {
  previewRecordPlan,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewIamPolicyUrls } from "./preview-direct-grant-policy";
import type {
  PreviewIamRevocationBindingsTarget,
  PreviewIamRevocationInput,
} from "./preview-iam-revocation";

/** Which access one step withdraws from a deployment's runtime secret. */
export type PreviewDeploymentAccess = "frontend" | "services";

export interface PreviewDeploymentRevocationInput
  extends PreviewIamRevocationInput {
  /** The one Vercel deployment whose runtime secret loses access. */
  readonly deploymentId: string;
  readonly remove: PreviewDeploymentAccess;
}

const accessorRole = "roles/secretmanager.secretAccessor";

type Plan = ReturnType<typeof previewRecordPlan>;

const ownsRuntimes = (resources: Plan["resources"]) => {
  const { api, worker } = resources.service_accounts;
  const own = `${resources.environment_id}-`;
  const domain = `@${previewSandboxProject}.iam.gserviceaccount.com`;
  return (
    resources.project === previewSandboxProject &&
    resources.region === previewSandboxRegion &&
    api !== worker &&
    [api, worker].every(
      (email) => email.startsWith(own) && email.endsWith(domain)
    )
  );
};

/** The deployment's single planned record at `phase`, or undefined. */
const recordOf = (
  prNumber: number,
  deploymentId: string,
  phase: PreviewDeploymentAccess
) => {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  // The plan refuses anything but a canonical deployment ID string.
  const plan = previewRecordPlan(prNumber, [{ deploymentId, phase }]);
  const [record] = plan.records;
  if (
    plan.records.length !== 1 ||
    record === undefined ||
    record.deploymentId !== deploymentId ||
    record.phase !== phase ||
    record.readers.join() !==
      (phase === "frontend" ? "api,worker,frontend" : "api,worker") ||
    !ownsRuntimes(plan.resources)
  ) {
    return undefined;
  }
  const { identity } = record;
  const name = `projects/${previewSandboxProjectNumber}/secrets/${identity.secretId}`;
  if (
    identity.name !== name ||
    !identity.secretId.startsWith(plan.resources.secret_prefix) ||
    !identity.principal.startsWith("principal://iam.googleapis.com/") ||
    !identity.principal.endsWith(`/subject/${deploymentId}`)
  ) {
    return undefined;
  }
  return { resources: plan.resources, record };
};

/**
 * The deployment's canonical runtime secret, the accessors the removal
 * starts from, and the accessors it must leave, or undefined.
 */
export const deploymentAccessTarget = ({
  prNumber,
  deploymentId,
  remove,
}: PreviewDeploymentRevocationInput):
  | PreviewIamRevocationBindingsTarget
  | undefined => {
  if (remove !== "frontend" && remove !== "services") return undefined;
  const planned = recordOf(prNumber, deploymentId, remove);
  if (planned === undefined) return undefined;
  const { resources, record } = planned;
  const runtimes = [
    `serviceAccount:${resources.service_accounts.api}`,
    `serviceAccount:${resources.service_accounts.worker}`,
  ];
  const readers =
    remove === "frontend" ? [...runtimes, record.identity.principal] : runtimes;
  const resource = `https://secretmanager.googleapis.com/v1/${record.identity.name}`;
  return {
    resource,
    ...previewIamPolicyUrls(resource),
    getMethod: "GET",
    bindings: new Map([[accessorRole, new Set(readers)]]),
    kept:
      remove === "frontend"
        ? new Map([[accessorRole, new Set(runtimes)]])
        : new Map(),
  };
};
