// One step of reopening one PR's preview: the installed Alchemy
// `GCP.IAM.Member` provider restores exactly one admission grant that
// revocation removed, and nothing else.
//
// - `api-access` restores `roles/run.invoker` for the PR's frontend invoker
//   on the PR's API service.
// - `frontend-access` restores `roles/iam.workloadIdentityUser` for the
//   incoming Vercel deployment on the PR's frontend invoker account.
//
// The step's target is the exact first-service-rollout target of
// `previewInitialServiceTargets`, pinned to the caller's policy etag: under
// the shared `previewDirectGrantPolicy` rules its first read must show an
// empty policy at that etag, the one write adds the canonical member under
// it, and the final read must show exactly that grant at the new etag. Any
// refusal, error status, conflict or doubt closes the provider: there is no
// retry or adoption. Only that one resource's policy requests are served.

import {
  previewAccountLogicalIds,
  previewAdmissionGrants,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { previewDirectGrantPolicy } from "./preview-direct-grant-policy";
import { firstCreateTransport } from "./preview-first-create-provider";
import { previewInitialServiceTargets } from "./preview-initial-service-policy";
import type { PreviewProviderInput } from "./preview-provider-http";

const PreviewAdmissionStep = Schema.Literals(["api-access", "frontend-access"]);
/** The admission grant one reopening apply restores. */
export type PreviewAdmissionStep = typeof PreviewAdmissionStep.Type;

export interface PreviewReopeningRequest extends PreviewProviderInput {
  /** The one Vercel deployment the reopened preview admits. */
  readonly deploymentId: string;
  readonly step: PreviewAdmissionStep;
  /** The etag of the step's empty policy, as freshly read after revocation. */
  readonly policyEtag: string;
  /** Allows the step's one grant, by its logical ID, before its write. */
  readonly authorize: (logicalId: string) => Promise<boolean>;
}

/** Each step's grant and the resource whose policy receives it. */
const steps = {
  "api-access": {
    parentId: previewServiceLogicalIds.api,
    logicalId: previewAdmissionGrants.api.logicalId,
  },
  "frontend-access": {
    parentId: previewAccountLogicalIds["frontend-invoker"],
    logicalId: previewAdmissionGrants.frontend.logicalId,
  },
} as const satisfies Record<
  PreviewAdmissionStep,
  { readonly parentId: string; readonly logicalId: string }
>;

const decodeRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    prNumber: Schema.Number,
    deploymentId: Schema.String,
    step: PreviewAdmissionStep,
    policyEtag: Schema.String.check(Schema.makeFilter(isIamPolicyEtag)),
    accessToken: Schema.declare(
      (u): u is PreviewReopeningRequest["accessToken"] => Redacted.isRedacted(u)
    ),
    request: Schema.declare(
      (u): u is PreviewReopeningRequest["request"] => u instanceof Function
    ),
    authorize: Schema.declare(
      (u): u is PreviewReopeningRequest["authorize"] => u instanceof Function
    ),
  }),
  { onExcessProperty: "error" }
);

/**
 * A copy of a plain object holding exactly the request's own data
 * properties, or undefined. Throws for anything but an object.
 */
const copyRequest = (input: PreviewReopeningRequest) => {
  const prototype = Object.getPrototypeOf(input);
  // Never run an accessor, and accept no symbol or inherited key.
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.getOwnPropertySymbols(input).length !== 0 ||
    !Object.values(Object.getOwnPropertyDescriptors(input)).every(
      (descriptor) => "value" in descriptor
    )
  )
    return;
  return Option.getOrUndefined(decodeRequest(input));
};

const build = (input: PreviewReopeningRequest) => {
  const copied = copyRequest(input);
  if (copied === undefined) return;
  const {
    prNumber,
    deploymentId,
    step,
    policyEtag,
    accessToken,
    request,
    authorize,
  } = copied;
  const expected = steps[step];
  // Throws for an invalid PR or deployment ID.
  const matching = previewInitialServiceTargets({
    prNumber,
    deploymentId,
  }).filter(
    (target) =>
      target.parentId === expected.parentId &&
      target.grants.length === 1 &&
      target.grants[0]?.logicalId === expected.logicalId
  );
  const [found] = matching;
  if (matching.length !== 1 || found === undefined) return;
  const target = { ...found, freshEtag: policyEtag };
  const policy = previewDirectGrantPolicy([target]);

  const transport = firstCreateTransport(
    {
      prNumber,
      accessToken,
      request: (url, init) => request(url, init),
      authorize: (logicalId) => authorize(logicalId),
    },
    [expected.logicalId],
    "services"
  );
  if (!transport) return;
  const provider = transport.serve({
    policy,
    // The target names only this PR's resource, which the first service
    // rollout created.
    verified: () => true,
    resource: () => transport.refuse,
    confirmed: () => policy.settledEtag(target.parentId),
  });
  return {
    fetch: provider.fetch,
    /** The step's policy has been read as empty at its etag, before apply. */
    planned: () => transport.active() && policy.allEmpty(),
    /** The step's final policy etag, once its grant read back exactly. */
    confirmed: provider.confirmed,
  };
};

/**
 * The fetch for one Alchemy apply that restores this PR's one admission
 * grant of `step`, `planned` once its empty policy has been read, and
 * `confirmed`, the resource's final policy etag once the grant read back
 * exactly. Undefined for invalid input.
 */
export const previewReopeningProvider = (input: PreviewReopeningRequest) => {
  try {
    return build(input);
  } catch {
    return undefined;
  }
};
