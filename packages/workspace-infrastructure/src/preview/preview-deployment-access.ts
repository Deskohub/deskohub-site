// One phase of opening one Vercel deployment's runtime secret: the installed
// Alchemy `GCP.IAM.Member` provider adds the direct accessor grants of
// `declarePreviewDeploymentSecret` on that secret alone, and nothing else.
//
// - `services` starts from the secret's empty policy and adds the PR's API
//   and worker runtime readers, one member per write.
// - `frontend` starts from exactly those two readers and adds the approved
//   deployment's federated principal beside them.
//
// The target is the deployment's own secret, named by the sandbox project
// number, pinned to the caller's policy etag. Under the shared
// `previewDirectGrantPolicy` rules, every write adds one canonical grant
// under the current etag and the readback must show exactly the expected
// grants at the new etag. Each grant is written once, after the caller's
// authorization of its logical ID. Any refusal, error status, conflict,
// lost reply or doubt closes the provider: there is no retry or adoption.
// Only that one secret's policy requests are served.

import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import {
  previewDeploymentSecret,
  previewEnvironmentResources,
  previewFrontendPool,
  previewSandboxProject,
  previewSandboxProjectNumber,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type PreviewDirectGrant,
  type PreviewDirectGrantReadBack,
  type PreviewDirectGrantTarget,
  previewDirectGrantPolicy,
  previewIamPolicyUrls,
} from "./preview-direct-grant-policy";
import {
  deploymentProviderFields,
  firstCreateTransport,
} from "./preview-first-create-provider";
import type { PreviewProviderInput } from "./preview-provider-http";

const PreviewDeploymentAccessPhase = Schema.Literals(["services", "frontend"]);
/** The access one apply adds to a deployment's runtime secret. */
export type PreviewDeploymentAccessPhase =
  typeof PreviewDeploymentAccessPhase.Type;

export interface PreviewDeploymentAccessRequest extends PreviewProviderInput {
  /** The one Vercel deployment whose runtime secret receives access. */
  readonly deploymentId: string;
  readonly phase: PreviewDeploymentAccessPhase;
  /** The etag of the phase's starting policy, as freshly read. */
  readonly policyEtag: string;
  /** Allows one grant, by its logical ID, immediately before its write. */
  readonly authorize: (
    logicalId: string,
    prior: PreviewDirectGrantReadBack
  ) => Promise<boolean>;
}

const accessorRole = "roles/secretmanager.secretAccessor";
const secretManager = "https://secretmanager.googleapis.com/v1";

const decodeRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    ...deploymentProviderFields,
    authorize: Schema.declare(
      (value): value is PreviewDeploymentAccessRequest["authorize"] =>
        value instanceof Function
    ),
    phase: PreviewDeploymentAccessPhase,
    policyEtag: Schema.String.check(Schema.makeFilter(isIamPolicyEtag)),
  }),
  { onExcessProperty: "error" }
);

/**
 * The deployment secret's policy target for `phase`, derived only from the
 * canonical Deskohub resources of the PR. Throws for an invalid PR or
 * deployment ID, or names that do not match the sandbox.
 */
const accessTarget = (
  prNumber: number,
  deploymentId: string,
  phase: PreviewDeploymentAccessPhase,
  policyEtag: string
) => {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid preview PR number");
  }
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const identity = previewDeploymentSecret(
    resources.environment_id,
    deploymentId
  );
  const domain = `@${previewSandboxProject}.iam.gserviceaccount.com`;
  const { api, worker } = resources.service_accounts;
  if (
    resources.project !== previewSandboxProject ||
    identity.name !==
      `projects/${previewSandboxProjectNumber}/secrets/${identity.secretId}` ||
    sandboxSecretIdFromName(identity.name) !== identity.secretId ||
    !identity.secretId.startsWith(`${resources.environment_id}-`) ||
    identity.principal !==
      `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deploymentId}` ||
    !api.endsWith(domain) ||
    !worker.endsWith(domain) ||
    api === worker
  ) {
    throw new Error("The preview deployment secret does not match");
  }
  const grant = (logicalId: string, member: string): PreviewDirectGrant => ({
    logicalId,
    role: accessorRole,
    member,
  });
  const readers = [
    grant(identity.logicalIds.api, `serviceAccount:${api}`),
    grant(identity.logicalIds.worker, `serviceAccount:${worker}`),
  ];
  const base = {
    parentId: identity.logicalIds.secret,
    ...previewIamPolicyUrls(`${secretManager}/${identity.name}`),
    getMethod: "GET",
    freshEtag: policyEtag,
  } as const;
  const target: PreviewDirectGrantTarget =
    phase === "services"
      ? { ...base, grants: readers }
      : {
          ...base,
          existingGrants: readers,
          grants: [grant(identity.logicalIds.frontend, identity.principal)],
        };
  return target;
};

const build = (input: PreviewDeploymentAccessRequest) => {
  const fields = ownDataFields(input);
  const copied =
    fields === undefined
      ? undefined
      : Option.getOrUndefined(decodeRequest(fields));
  if (copied === undefined) return;
  const {
    prNumber,
    deploymentId,
    phase,
    policyEtag,
    accessToken,
    request,
    authorize,
  } = copied;
  const target = accessTarget(prNumber, deploymentId, phase, policyEtag);
  const policy = previewDirectGrantPolicy([target]);

  const transport = firstCreateTransport(
    {
      prNumber,
      accessToken,
      request: (url, init) => request(url, init),
      authorize: async (logicalId) => {
        const previous = policy.readBack(target.parentId);
        return previous !== undefined && (await authorize(logicalId, previous));
      },
    },
    target.grants.map((g) => g.logicalId),
    "record"
  );
  if (!transport) return;
  const provider = transport.serve({
    policy,
    // The policy serves only this deployment's own secret.
    verified: (parentId) => parentId === target.parentId,
    resource: () => transport.refuse,
    confirmed: () => policy.settledEtag(target.parentId),
  });
  return {
    fetch: provider.fetch,
    /** The phase's starting policy has been read at its etag, before apply. */
    planned: () => transport.active() && policy.allFresh(),
    /** The secret's final policy etag, once every grant read back exactly. */
    confirmed: provider.confirmed,
  };
};

/**
 * The fetch for one Alchemy apply that adds `phase`'s accessor grants on
 * this deployment's runtime secret, `planned` once the phase's starting
 * policy has been read at its etag, and `confirmed`, the secret's final
 * policy etag once every grant read back exactly. Undefined for invalid
 * input.
 */
export const previewDeploymentAccessProvider = (
  input: PreviewDeploymentAccessRequest
) => {
  try {
    return build(input);
  } catch {
    return undefined;
  }
};
